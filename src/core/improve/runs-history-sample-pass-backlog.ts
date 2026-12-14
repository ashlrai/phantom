/**
 * Runs-history sampler pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. The daemon's `runs-history-sample` off-tick job
 * (src/core/daemon/loop.ts) offers sampleIfDue
 * (src/core/fleet/runs-history.ts) on the self-improvement cadence —
 * every twentieth maintenance tick while selfImprove is armed — which
 * appends one counts-only RunsSample to
 * $ASHLR_HOME/fleet/runs-history.jsonl: the journal the runs-history
 * API window, the stall-window projection, the console capacity
 * panes and the runs-history improvement-backlog feed read. Until
 * runs-history-sample-pass-journal.ts the sampler's whole verdict was
 * one boolean — true when a sample appended, false inside its own
 * 60-second throttle — reduced to the tick ledger's ok/skipped
 * verdict, and the sample itself collapses its two source reads into
 * nullable fields: a runs-dir state read that throws, a degraded
 * queue/status.json and a failed or unavailable process-table read
 * all still append and still return true, so every degraded shape
 * looked identical to a healthy pass over a quiet fleet — lanes:[]
 * paused:null workers:null filling the journal while `phm queue
 * stats`-adjacent capacity surfaces read an empty fleet. A thrown
 * read or append degraded the phase but left no durable trace beyond
 * the tick ledger's error bit.
 * appendRunsHistorySamplePass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-runs-history-sample.jsonl — sampled AND
 * designed-absence ('not due') rows included, so the journal doubles
 * as the pass's heartbeat — plus 'pass-error' rows for passes that
 * threw before reporting.
 * runsHistorySamplePassBacklogItems folds that journal into
 * discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network, git or
 *    gh is touched. A missing journal is a clean empty source — the
 *    writer creates it lazily on the first pass; an unreadable or
 *    non-file one yields the degraded-source item alone rather than
 *    folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at RUNS_HISTORY_SAMPLE_MIN_PASSES adverse
 *    rows inside the window AND RUNS_HISTORY_SAMPLE_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    RUNS_HISTORY_SAMPLE_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the pass has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring. Any signal string the writer records folds
 *    — the named keys get their titles, and an unrecognized key still
 *    emits under its own recorded name.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed, off-tick maintenance is enabled and the
 *    tick count lands on the cadence — three designed silences this
 *    fold cannot see (the self-improvement flag lives in fleet config
 *    the backlog does not read, and a stopped daemon journals nothing
 *    anywhere). Silence is a designed absence here, the same call the
 *    sibling pass feeds make for their on-cadence jobs; the degraded
 *    journal and recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    history and carries no repository column — items emit only when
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
  RUNS_HISTORY_SAMPLE_PASS_JOURNAL_RELATIVE,
  RUNS_HISTORY_SAMPLE_PASS_MAX_DETAIL_CHARS,
  RUNS_HISTORY_SAMPLE_PASS_MAX_SIGNALS,
} from './runs-history-sample-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const RUNS_HISTORY_SAMPLE_BACKLOG_MAX_ITEMS = 8;
const RUNS_HISTORY_SAMPLE_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const RUNS_HISTORY_SAMPLE_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const RUNS_HISTORY_SAMPLE_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const RUNS_HISTORY_SAMPLE_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const RUNS_HISTORY_SAMPLE_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const RUNS_HISTORY_SAMPLE_TAIL_BYTES = 512 * 1024;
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
const RUNS_HISTORY_SAMPLE_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass threw before reporting — a sampler read, throttle-check or append failure inside the off-tick job',
    title: 'Runs-history sampler keeps failing',
  },
  'src-dir-unreported': {
    label: 'a sample appended but the runs-dir state read\'s sourceState was never captured — readFleetRunsDirState threw (its contract says it never does) or the capture seam drifted, so the sample recorded lanes:[] paused:null while every consumer reads an empty fleet',
    title: 'Runs-history lane evidence source went unreported',
  },
  'src-status-missing': {
    label: 'the runs dir exists but its queue/status.json reported \'missing\' — the dispatcher\'s status producer never wrote, so every sample records lanes:[] paused:null and the fleet\'s lane occupancy evidence is dark while reads keep answering',
    title: 'Runs-history lane evidence keeps finding status.json missing',
  },
  'src-status-degraded': {
    label: 'queue/status.json reported \'degraded\' — the file is present but unreadable, oversized, unparseable or failed its field contract, so lanes and paused come from partial or absent evidence',
    title: 'Runs-history lane evidence keeps finding status.json degraded',
  },
  'src-status-unreported': {
    label: 'the runs-dir state read reported a state but its sources.status entry was never captured — contract drift between the sampler and the state reader, so the lane-evidence source\'s health is unknown',
    title: 'Runs-history status source state went unreported',
  },
  'src-workers-unavailable': {
    label: 'the /bin/ps process-table read reported \'unavailable\' — the spawn failed or its output did not parse, so workers/leaders stay null in every sample and the live-process columns are dark',
    title: 'Runs-history process-table read keeps reporting unavailable',
  },
  'src-workers-unreported': {
    label: 'a sample appended but the process-table read\'s sourceState was never captured — contract drift, so the workers/leaders evidence source\'s health is unknown',
    title: 'Runs-history workers source state went unreported',
  },
};

export interface RunsHistorySamplePassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-runs-history-sample.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-runs-history-sample.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default RUNS_HISTORY_SAMPLE_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default RUNS_HISTORY_SAMPLE_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface RunsHistorySamplePassRow {
  atMs: number;
  state: 'ok' | 'degraded' | 'error';
  signals: string[];
  /** The pass's own compact evidence line, when the writer recorded one. */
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
function projectRow(value: unknown): RunsHistorySamplePassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > RUNS_HISTORY_SAMPLE_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > RUNS_HISTORY_SAMPLE_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as RunsHistorySamplePassRow['state'],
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

export interface RunsHistorySamplePassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: RunsHistorySamplePassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: RunsHistorySamplePassRow | null;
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
export function foldRunsHistorySamplePasses(
  rows: readonly RunsHistorySamplePassRow[],
  nowMs: number,
  windowMs: number,
): RunsHistorySamplePassFold {
  const fold: RunsHistorySamplePassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + RUNS_HISTORY_SAMPLE_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: RunsHistorySamplePassRow | null = null;
  let newestClean: RunsHistorySamplePassRow | null = null;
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
export function runsHistorySamplePassCells(fold: RunsHistorySamplePassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - RUNS_HISTORY_SAMPLE_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < RUNS_HISTORY_SAMPLE_MIN_PASSES || accum.days.size < RUNS_HISTORY_SAMPLE_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-runs-history-sample.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendRunsHistorySamplePass / appendRunsHistorySamplePassError in src/core/improve/runs-history-sample-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of the daemon\'s runs-history-sample off-tick job, which offers sampleIfDue (src/core/fleet/runs-history.ts) on the self-improvement cadence and appends one counts-only RunsSample — per-lane running/target/queued/held plus worker, leader and paused readings — to $ASHLR_HOME/fleet/runs-history.jsonl, the journal the runs-history API window, the stall-window projection, the console capacity panes and the runs-history improvement-backlog feed read. The job captures the sampler\'s two source reads through collectRunsSample\'s own injection seams: dirState is readFleetRunsDirState\'s sourceState (src/core/fleet/runs-dir-state.ts), statusSource is its sources.status entry — the one source behind the sample\'s lanes and paused fields, queue/status.json — and workersState is listLiveWorkers\' sourceState (src/core/fleet/runs-live-workers.ts, the /bin/ps process-table read behind workers/leaders). Until the journal existed the pass\'s whole verdict was one boolean reduced to the tick ledger\'s ok/skipped record, and the sample collapses degraded sources into nullable fields: a runs-dir read that throws, a degraded status.json and an unavailable process-table read all still append and still return true, so lanes:[] paused:null workers:null filled the journal while every consumer read an empty fleet.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the runs-history-sample job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet genuinely has no lanes and no live workers (a quiet or not-yet-started fleet records the same empty-lane shape healthy sources produce — check queue/status.json exists and parses before treating lanes:[] as dark evidence), the status.json absence is a designed first-run state on an install whose dispatcher legitimately never ran, the process-table read is unavailable on a host without a usable /bin/ps (a designed platform absence), or repairing the cause needs an owner decision (credentials, billing, a protected gate, gh auth, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

function signalKindText(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the runs-history sampler pass — it keeps recording '${signal}'`
    : `the runs-history sampler pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Runs-history sampler keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: RunsHistorySamplePassFold, repo: string): string {
  const windowDays = Math.round(RUNS_HISTORY_SAMPLE_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled runs-history sampler on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${RUNS_HISTORY_SAMPLE_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the lane-occupancy evidence pipeline behind the runs-history API window, the stall-window projection, the console capacity panes and the runs-history improvement-backlog feed is degraded while the daemon looks healthy.`,
    '',
    `The runs-history-sample off-tick job (launched from src/core/daemon/loop.ts on the self-improvement cadence) offers sampleIfDue, which appends one counts-only RunsSample — per-lane running/target/queued/held plus worker, leader and paused readings — to fleet/runs-history.jsonl under the Phantom home, the journal those consumers read. The sampler self-throttles to one sample per minute against the persisted journal and never backfills; its whole verdict is one boolean, and the sample collapses its two source reads into nullable fields — a runs-dir read that throws, a degraded queue/status.json and an unavailable process-table read all still append and still return true, so degraded evidence looked identical to a healthy pass over a quiet fleet. '${accum.signal}' is the writer's own classification of the captured source states; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps firing: for 'src-dir-unreported' reproduce the runs-dir state read — readFleetRunsDirState (src/core/fleet/runs-dir-state.ts) contracts never to throw, so a throw means a bug in the read itself or the capture seam in the daemon job drifted; check the job's wrapper still assigns dirState/statusSource through collectRunsSample's readRunsDir injection. For 'src-status-missing' check <runs dir>/queue/status.json — the dispatcher's status producer (contrib/mac/dispatchd.py writes it each tick) either never ran on this install or writes elsewhere; a runs dir that exists without status.json means dispatchd has not produced, which on an armed fleet is dark lane evidence. For 'src-status-degraded' inspect queue/status.json under the runs dir the same way readFleetRunsDirState does — lstat, JSON.parse, then the field contract (last_tick timestamp, pause state, mem_free_pct, the lanes object with running/target/queued safe integers and held boolean): a permission or custody failure, an oversized or torn file, or shape drift each land 'degraded' while lanes and paused stay null. For 'src-status-unreported' check for contract drift — sources.status is a closed 'healthy'|'missing'|'degraded' vocabulary; anything else means the state reader and the sampler disagree about the shape. For 'src-workers-unavailable' check the process-table read — listLiveWorkers (src/core/fleet/runs-live-workers.ts) spawns /bin/ps -axo pid=,etime=,command= with a 5s timeout: a missing or restricted ps, a timeout under host load, or output that fails parsePsTable all report 'unavailable' while workers/leaders stay null in every sample. For 'src-workers-unreported' check the same capture seam for the workersState assignment. A designed absence — a missing runs dir (dirState 'missing' suppresses the status cells), a 'not due' pass inside the throttle, a genuinely lane-less fleet with healthy status.json, an unavailable ps on a host without one, self-improvement off — emits no signal and still journals its tallies. If the streak was a bounded incident the later passes recovered from, self-improvement was turned off or the daemon stopped, the runs dir moved, the fleet legitimately has no lanes or workers, the status.json absence is a designed first-run state, the ps absence is a designed platform state, or the right fix is owner-only — report no-change and name the evidence.`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `runs-history-sample-pass-degraded-${sha(`runs-history-sample-pass-degraded:${state}`)}`;
  return {
    id,
    title: 'Runs-history sampler pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's runs-history sampler pass journal at metrics/improve-runs-history-sample.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled sampler writes can no longer be folded, so a degraded or dead runs-history pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendRunsHistorySamplePass functions in src/core/improve/runs-history-sample-pass-journal.ts inside the daemon\'s runs-history-sample off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no runs-history-sample pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'runs-history-sample',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: RunsHistorySamplePassFold, repo: string): CloudBacklogItem {
  return {
    id: `runs-history-sample-pass-${sha(`runs-history-sample-pass:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'runs-history-sample',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the runs-history
 * sampler pass journal. Total: a missing journal yields no items (no
 * pass has been recorded — a clean empty source), an unreadable or
 * non-file journal yields the degraded-source item alone, and any
 * read or fold failure yields no items rather than throwing into
 * discovery. There is deliberately no stall item: the pass launches
 * only while self-improvement is armed on the off-tick cadence, so
 * silence is a designed absence this fold cannot distinguish from a
 * dead daemon.
 */
export async function runsHistorySamplePassBacklogItems(opts: RunsHistorySamplePassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, RUNS_HISTORY_SAMPLE_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : RUNS_HISTORY_SAMPLE_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, RUNS_HISTORY_SAMPLE_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: RunsHistorySamplePassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldRunsHistorySamplePasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = runsHistorySamplePassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? RUNS_HISTORY_SAMPLE_BACKLOG_MAX_ITEMS, RUNS_HISTORY_SAMPLE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
