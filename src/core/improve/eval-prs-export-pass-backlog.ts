/**
 * Eval-prs-export pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. exportEvalPrs
 * (src/core/fleet/eval-prs-export.ts) is the daemon's `eval-prs-export`
 * off-tick job on a wall-clock interval (default 10 min, inside
 * dispatchd's 900 s freshness bound): it discovers the fleet repos,
 * runs one bounded `gh pr list --state merged` read per repo and
 * atomically refreshes <runs>/metrics/eval-prs.json — the gh-shaped
 * export dispatchd's eval-report probe feeds `phm fleet eval-report
 * --prs` and, through it, the fleet controller's post-merge quality
 * weights, the channel outside-agent merges reach route quality
 * through. Until eval-prs-export-pass-journal.ts its whole
 * EvalPrsExportReport — state, per-repo read states, the
 * rows/fetchedRows/droppedRows/bytes tallies — was returned to the
 * tick wrapper and dropped except for the ok/degraded/skipped verdict
 * the tick ledger kept, so a pass whose repo discovery went incomplete,
 * whose gh reads partially failed, whose export landed EMPTY over
 * clean reads, or whose write failed looked identical to a healthy
 * pass — and eval-prs.json aging out under dispatchd's freshness
 * bound starves the post-merge 'stable' resolutions the quality
 * weights score on, with nothing naming the producer.
 * appendEvalPrsExportPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-eval-prs-export.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — plus
 * 'pass-error' rows for passes that reported or threw a failure.
 * evalPrsExportPassBacklogItems folds that journal into discoverBacklog.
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
 *    signal cell emits only at EVAL_PRS_EXPORT_MIN_PASSES adverse
 *    rows inside the window AND EVAL_PRS_EXPORT_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    EVAL_PRS_EXPORT_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the pass has since recovered from never queues a
 *    session.
 *  - NO STALL ITEM, deliberately: the job launches on its own
 *    wall-clock interval while off-tick maintenance is enabled — a
 *    stopped daemon or a disabled export journals nothing anywhere,
 *    silences this fold cannot distinguish from a designed absence.
 *    The degraded journal and recurring-signal cells are the whole
 *    feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and its gh reads — items emit only when the backlog target's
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
  EVAL_PRS_EXPORT_PASS_JOURNAL_RELATIVE,
  EVAL_PRS_EXPORT_PASS_MAX_DETAIL_CHARS,
  EVAL_PRS_EXPORT_PASS_MAX_SIGNALS,
} from './eval-prs-export-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const EVAL_PRS_EXPORT_BACKLOG_MAX_ITEMS = 8;
const EVAL_PRS_EXPORT_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const EVAL_PRS_EXPORT_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const EVAL_PRS_EXPORT_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const EVAL_PRS_EXPORT_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs on a 10-minute interval, so a day of
 * silence already means many missed intervals or a recovered
 * condition.
 */
export const EVAL_PRS_EXPORT_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per interval pass keeps months inside this. */
const EVAL_PRS_EXPORT_TAIL_BYTES = 512 * 1024;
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
const EVAL_PRS_EXPORT_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass reported state:\'error\' or threw before reporting — repo discovery failed, no valid owner/name repos in scope, an invalid repo in the export scope, every repo read failed, the atomic write failed or the pass was cancelled',
    title: 'Merged-PR export keeps failing before reporting',
  },
  'export-degraded': {
    label: 'the export that landed is incomplete evidence — repo discovery incomplete, one or more repo gh reads failed, a repo reached the row limit gh cannot distinguish from a truncated page, or the byte cap dropped fetched rows — so metrics/eval-prs.json is missing merges the post-merge quality weights should see',
    title: 'Merged-PR export keeps landing degraded',
  },
  'empty-export': {
    label: 'every scoped repo read cleanly yet the export carries zero merged PRs in the window — either the fleet genuinely had no merges or the gh read returns valid-but-empty evidence (renamed or transferred repos, search drift, an auth scope that lists but cannot see merges), and the pass cannot tell those apart',
    title: 'Merged-PR export keeps landing empty',
  },
};

export interface EvalPrsExportPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-eval-prs-export.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-eval-prs-export.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default EVAL_PRS_EXPORT_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default EVAL_PRS_EXPORT_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface EvalPrsExportPassRow {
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
function projectRow(value: unknown): EvalPrsExportPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > EVAL_PRS_EXPORT_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > EVAL_PRS_EXPORT_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as EvalPrsExportPassRow['state'],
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

export interface EvalPrsExportPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: EvalPrsExportPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: EvalPrsExportPassRow | null;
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
export function foldEvalPrsExportPasses(
  rows: readonly EvalPrsExportPassRow[],
  nowMs: number,
  windowMs: number,
): EvalPrsExportPassFold {
  const fold: EvalPrsExportPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + EVAL_PRS_EXPORT_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: EvalPrsExportPassRow | null = null;
  let newestClean: EvalPrsExportPassRow | null = null;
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
export function evalPrsExportPassCells(fold: EvalPrsExportPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - EVAL_PRS_EXPORT_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < EVAL_PRS_EXPORT_MIN_PASSES || accum.days.size < EVAL_PRS_EXPORT_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-eval-prs-export.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendEvalPrsExportPass / appendEvalPrsExportPassError in src/core/improve/eval-prs-export-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of exportEvalPrs (src/core/fleet/eval-prs-export.ts), the daemon\'s eval-prs-export off-tick job that discovers the fleet repos, runs one bounded `gh pr list --state merged` read per repo and atomically refreshes metrics/eval-prs.json on a wall-clock interval — the gh-shaped export dispatchd\'s eval-report probe feeds `phm fleet eval-report --prs` and, through it, the fleet controller\'s post-merge quality weights. Until the journal existed the pass\'s whole report was dropped except for the tick ledger\'s ok/degraded/skipped verdict.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), the export was disabled or the daemon stopped (the job launches on its own wall-clock interval while off-tick maintenance is enabled — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), gh is genuinely absent on the host (state:\'missing\' is a designed absence the writer does not signal — check `gh --version` on the daemon\'s PATH before treating it as breakage), the fleet genuinely had no merges in the window (for \'empty-export\' verify metrics/jobs.jsonl and the outside-PR outcomes journal really show no merges the export could carry — a quiet fleet and valid-but-empty gh evidence both fold to zero rows, so count merge evidence directly), the row or byte caps tripped on a legitimately huge window (the producer\'s detail names which bound — a repo at the per-repo limit or droppedRows>0 is honest truncation the next pass re-reads, not corruption), or repairing the cause needs an owner decision (credentials, billing, a protected gate, GitHub-side permissions — report no-change and name the evidence).';

function signalKindText(signal: string): string {
  const entry = PASS_SIGNAL_LABELS[signal];
  return entry === undefined
    ? `the eval-prs-export pass — it keeps recording '${signal}'`
    : `the eval-prs-export pass — ${entry.label}`;
}

function signalTitle(signal: string): string {
  const entry = PASS_SIGNAL_LABELS[signal];
  if (entry !== undefined) return entry.title.slice(0, MAX_TITLE_CHARS);
  return `Merged-PR export keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: EvalPrsExportPassFold, repo: string): string {
  const windowDays = Math.round(EVAL_PRS_EXPORT_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled merged-PR export on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${EVAL_PRS_EXPORT_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the eval-report evidence channel dispatchd's quality probe and \`phm fleet eval-report\` read is degraded while the daemon looks healthy.`,
    '',
    `The eval-prs-export off-tick job (exportEvalPrs in src/core/fleet/eval-prs-export.ts, launched from src/core/daemon/loop.ts on a wall-clock interval inside dispatchd's 900 s freshness bound) appends its pass rows to metrics/improve-eval-prs-export.jsonl under the runs dir and refreshes metrics/eval-prs.json — the gh-shaped merged-PR export whose stable post-merge resolutions and recorded author logins the fleet controller's post-merge quality weights score, including outside-agent merges. Until appendEvalPrsExportPass journaled each pass the tick wrapper kept only the ok/degraded/skipped verdict — every degraded report's per-repo failures, truncation bounds and row tallies were discarded, and an empty export over clean reads recorded ok identically to a full one. '${accum.signal}' is the writer's own classification of those reports.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'pass-error' find which bound the producer hit — the row's detail carries its bounded reason (repo discovery failed, no valid owner/name repos, an invalid repo in scope, every repo read failed, the atomic write failed or a cancellation); reproduce with \`phm fleet eval-prs-export --json\` (dry-run reads the same gh path without writing) and check gh auth, repo discovery (metrics/jobs.jsonl repo evidence) and the runs dir write path. For 'export-degraded' the producer's detail names the tripped bound — 'repo discovery incomplete' means the discovered repo set is partial, 'one or more repo reads failed' names the failed repos in the row's failedRepos= tally (check each repo's gh readability and whether it moved or went private), 'one or more repos reached the row limit' means a repo's merged volume exceeds the per-repo cap inside the window, and 'export reached the byte limit' means droppedRows>0 — verify whether metrics/eval-prs.json's newest-prefix export still covers what dispatchd's probe needs. For 'empty-export' every scoped repo read 'ok' yet rows=0 — verify the fleet really recorded no merges in the window (metrics/jobs.jsonl terminal outcomes, the outside-PR outcomes journal, \`gh pr list --repo <repo> --state merged --search 'merged:>=<since>'\` by hand) before treating it as gh returning valid-but-empty evidence; a genuinely quiet fleet is a designed state this feed cannot distinguish, so confirm merge activity exists before changing code. A designed absence — gh missing (state:'missing'), self-improvement or off-tick maintenance off, a bounded incident the newest retained row no longer carries — emits no signal and still journals its tallies. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `eval-prs-export-degraded-${sha(`eval-prs-export-degraded:${state}`)}`;
  return {
    id,
    title: 'Merged-PR export pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's merged-PR export pass journal at metrics/improve-eval-prs-export.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled export writes can no longer be folded, so a degraded or dead export lane would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendEvalPrsExportPass / appendEvalPrsExportPassError functions in src/core/improve/eval-prs-export-pass-journal.ts inside the daemon\'s eval-prs-export off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no eval-prs-export pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'eval-prs-export',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: EvalPrsExportPassFold, repo: string): CloudBacklogItem {
  return {
    id: `eval-prs-export-${sha(`eval-prs-export:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'eval-prs-export',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the eval-prs-export
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches on its own
 * wall-clock interval while off-tick maintenance is enabled, so
 * silence is a designed absence this fold cannot distinguish from a
 * dead daemon.
 */
export async function evalPrsExportPassBacklogItems(opts: EvalPrsExportPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : EVAL_PRS_EXPORT_WINDOW_HOURS * 3_600_000;
    const journalPath = opts.journalPath ?? join(runsDir, EVAL_PRS_EXPORT_PASS_JOURNAL_RELATIVE);
    const tail = await readLedgerTail(journalPath, EVAL_PRS_EXPORT_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: EvalPrsExportPassRow[] = [];
    const skippedRows = { count: 0 };
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows.count++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows.count++; continue; }
      rows.push(row);
    }
    const fold = foldEvalPrsExportPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows.count;
    const cells = evalPrsExportPassCells(fold);
    const limit = Math.max(1, Math.min(opts.limit ?? EVAL_PRS_EXPORT_BACKLOG_MAX_ITEMS, EVAL_PRS_EXPORT_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
