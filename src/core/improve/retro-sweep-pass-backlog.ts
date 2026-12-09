/**
 * Retro-sweep pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. runRetroSweepSync
 * (src/core/learn/retro/sweep-sync.ts) is the daemon's
 * `retro-sweep-sync` off-tick job on the self-improvement cadence
 * (every twentieth maintenance tick while selfImprove is armed,
 * launched in src/core/daemon/loop.ts): it attempts the self-gated
 * nightly retro, then — only when the last COMPLETED sweep from any
 * caller is older than the shared hourly interval — runs sweepRetros,
 * the pass that produces the retros and knowledge candidates
 * withApprovedKnowledge injects into every dispatched prompt. Until
 * retro-sweep-pass-journal.ts its whole {state, lastSweptAt, nightly,
 * sweep} result was returned to the tick wrapper and reduced to the
 * ok/skipped/degraded verdict the tick ledger kept — and a reported
 * 'error' carried no failure text at all, the sync's catch discarded
 * it. Two degraded states never became work:
 *
 *  - 'busy' settled 'skipped' on every pass. isRetroSweepInFlight
 *    covers the sweepRetros promise any caller in this process holds;
 *    in the daemon the only caller is this job, single-flight, so a
 *    recurring 'busy' means an earlier sweep never settled — a hung
 *    store read or model call that outlived the off-tick deadline and
 *    finished detached, leaving the shared in-flight promise pending
 *    forever. Every later cadence pass deferred while the learning
 *    pipeline starved, and no surface recorded it.
 *  - 'error' (a throwing deps load, a broken retro-sweep.json read or
 *    a dead sweep call) and a pass that threw before reporting left
 *    only the tick ledger's error bit — the same dormancy the sibling
 *    pass journals closed for their producers.
 *
 * appendRetroSweepPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-retro-sweep-sync.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — plus
 * 'pass-error' rows for passes that reported or threw a failure.
 * retroSweepSyncPassBacklogItems folds that journal into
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
 *    signal cell emits only at RETRO_SWEEP_SYNC_MIN_PASSES adverse
 *    rows inside the window AND RETRO_SWEEP_SYNC_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    RETRO_SWEEP_SYNC_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the pass has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring.
 *  - Per-source sweep degradation stays with its owner feed:
 *    sweep.unavailable labels and the nightly outcome ride the row's
 *    detail as heartbeat evidence, but retro-sweep-backlog.ts already
 *    folds the sweep's own retro-sweeps.jsonl rows and
 *    nightly-retro-backlog.ts folds nightly-retro.jsonl — this feed
 *    never re-items evidence those journals carry.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed on the off-tick cadence — three designed
 *    silences this fold cannot see (the self-improvement flag lives
 *    in fleet config the backlog does not read, and a stopped daemon
 *    journals nothing anywhere). Silence is a designed absence here,
 *    the same call the sibling pass feeds make for their on-cadence
 *    jobs; the degraded journal and recurring-signal cells are the
 *    whole feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and its retro pipeline — items emit only when the backlog
 *    target's repository name is 'phantom', the same last-segment
 *    rule the sibling feeds apply. Dedup is downstream: the item id
 *    hashes the signal key, never the counts or timestamps, so a
 *    refresh re-derives the same id and appendUserBacklogItems adds
 *    only what is new; a pass that recovers simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  RETRO_SWEEP_PASS_JOURNAL_RELATIVE,
  RETRO_SWEEP_PASS_MAX_DETAIL_CHARS,
  RETRO_SWEEP_PASS_MAX_SIGNALS,
} from './retro-sweep-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const RETRO_SWEEP_SYNC_BACKLOG_MAX_ITEMS = 8;
const RETRO_SWEEP_SYNC_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const RETRO_SWEEP_SYNC_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const RETRO_SWEEP_SYNC_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const RETRO_SWEEP_SYNC_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const RETRO_SWEEP_SYNC_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const RETRO_SWEEP_SYNC_TAIL_BYTES = 512 * 1024;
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
const RETRO_SWEEP_SYNC_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass reported state:\'error\' or threw before reporting — an unexpected failure inside the retro-sweep sync (the nightly attempt, the sweptAt state read, the deps load or the sweep call itself)',
    title: 'Retro-sweep pass keeps failing before reporting',
  },
  'sweep-busy': {
    label: 'the pass keeps finding a sweep already in flight — sweepRetros\' shared in-flight promise never settled, so every cadence pass since has deferred; a wedged sweep (a hung store read or model call that outlived the off-tick deadline and finished detached) starves the daemon-side learning pipeline while recording \'skipped\'',
    title: 'Retro-sweep pass keeps deferring on a wedged sweep',
  },
};

export interface RetroSweepSyncPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-retro-sweep-sync.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-retro-sweep-sync.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default RETRO_SWEEP_SYNC_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default RETRO_SWEEP_SYNC_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface RetroSweepSyncPassRow {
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
function projectRow(value: unknown): RetroSweepSyncPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > RETRO_SWEEP_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > RETRO_SWEEP_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as RetroSweepSyncPassRow['state'],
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

export interface RetroSweepSyncPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: RetroSweepSyncPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: RetroSweepSyncPassRow | null;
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
export function foldRetroSweepSyncPasses(
  rows: readonly RetroSweepSyncPassRow[],
  nowMs: number,
  windowMs: number,
): RetroSweepSyncPassFold {
  const fold: RetroSweepSyncPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + RETRO_SWEEP_SYNC_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: RetroSweepSyncPassRow | null = null;
  let newestClean: RetroSweepSyncPassRow | null = null;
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
export function retroSweepSyncPassCells(fold: RetroSweepSyncPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - RETRO_SWEEP_SYNC_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < RETRO_SWEEP_SYNC_MIN_PASSES || accum.days.size < RETRO_SWEEP_SYNC_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-retro-sweep-sync.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendRetroSweepPass / appendRetroSweepPassError in src/core/improve/retro-sweep-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of runRetroSweepSync (src/core/learn/retro/sweep-sync.ts), the daemon\'s retro-sweep-sync off-tick job that attempts the self-gated nightly retro and then, only when the last completed sweep from any caller is older than the shared hourly interval, runs sweepRetros — the pass that produces the retros and knowledge candidates withApprovedKnowledge injects into every dispatched prompt — on the self-improvement cadence. Until the journal existed the pass\'s whole result was dropped except for the tick ledger\'s ok/skipped/degraded verdict, a \'busy\' deferral settled \'skipped\' forever, and a reported \'error\' carried no failure text: a wedged sweep or a dead pipeline looked identical to a healthy pass over a quiet window.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the retro-sweep-sync job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the Verse console\'s hourly sweep timer or a manual sweep legitimately holds the cadence on this install (state \'fresh\' — a designed absence that emits no signal; \'busy\' only signals while it recurs, so a busy streak that resolved into sweeps is recovery, not this item), the ASHLR_RETRO_SWEEP_TIMER kill switch is set (state \'disabled\' — the env gate refusing background sweeping by design, no signal), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

function signalKindText(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the retro-sweep pass — it keeps recording '${signal}'`
    : `the retro-sweep pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Retro-sweep pass keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: RetroSweepSyncPassFold, repo: string): string {
  const windowDays = Math.round(RETRO_SWEEP_SYNC_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  const sweepBusyGuidance = accum.signal === 'sweep-busy'
    ? ' For \'sweep-busy\' find the wedged sweep: isRetroSweepInFlight (src/core/learn/retro/sweep.ts) reports the shared sweepInFlight promise still pending — a sweepRetros call that outlived its off-tick deadline (TICK_PHASE_RETRO_SWEEP_SYNC_MS, 5 minutes) keeps running detached, so check what the sweep was waiting on (a hung deps read — the ledger/inbox/cloud/Devin/leader guards inside runSweep, a model call past its daily cap, a store write) and whether sweptAt ever advanced again; the pass itself is healthy — it is correctly deferring — so the fix is unwedging or bounding the sweep, not the scheduler.'
    : '';
  return [
    `Phantom's scheduled retro-sweep pass on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${RETRO_SWEEP_SYNC_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the daemon-side learning pipeline's scheduler is degraded while the daemon looks healthy.`,
    '',
    `The retro-sweep-sync off-tick job (runRetroSweepSync in src/core/learn/retro/sweep-sync.ts, launched from src/core/daemon/loop.ts on the self-improvement cadence — every twentieth maintenance tick while foundry.selfImprove is armed) attempts the self-gated nightly retro, then sweeps retros into knowledge candidates only when the last completed sweep from any caller is older than the shared hourly interval. Its whole {state, lastSweptAt, nightly, sweep} result used to be reduced to the tick ledger's ok/skipped/degraded verdict: 'busy' settled 'skipped' on every pass, 'error' carried no failure text, and a pass that threw before reporting left only the tick ledger's error bit — a wedged or dead learning pipeline looked identical to a healthy pass over a quiet window. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'pass-error' find which call inside runRetroSweepSync threw or reported state:'error' — the bounded error text rides the row's detail (the nightly attempt's own catch already reports 'unavailable' rather than throwing, so an 'error' state means the sweptAt state read, the deps load or the sweep call itself failed); for a thrown-before-reporting row check the daemon's phase log and the tick ledger for the retro-sweep-sync phase's lastError. For 'sweep-busy' check whether a sweepRetros promise is genuinely still pending in the daemon process (the job is single-flight per name, so recurring busy can only mean the shared in-flight promise never settled — a detached sweep outliving its deadline) versus a legitimately long sweep; count sweptAt advances in ~/.ashlr/learn/retro-sweep.json and completed rows in ~/.ashlr/learn/retro-sweeps.jsonl to see whether ANY sweep has completed recently — a frozen sweptAt alongside recurring 'busy' rows is the wedged signature. A designed absence — 'fresh' (the Verse console timer, a manual POST or a stale-GET kick holds the hourly cadence), 'disabled' (ASHLR_RETRO_SWEEP_TIMER=0 or a test runner), 'stopped' (the pass aborted), self-improvement off — emits no signal and still journals its tallies; per-source sweep degradation (sweep.unavailable labels) and nightly outcomes stay owned by retro-sweep-backlog and nightly-retro-backlog, whose journals this feed deliberately does not re-item. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}${sweepBusyGuidance}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `retro-sweep-sync-degraded-${sha(`retro-sweep-sync-degraded:${state}`)}`;
  return {
    id,
    title: 'Retro-sweep pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's retro-sweep pass journal at metrics/improve-retro-sweep-sync.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled retro-sweep scheduler writes can no longer be folded, so a wedged or dead learning pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendRetroSweepPass functions in src/core/improve/retro-sweep-pass-journal.ts inside the daemon\'s retro-sweep-sync off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no retro-sweep pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'retro-sweep-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: RetroSweepSyncPassFold, repo: string): CloudBacklogItem {
  return {
    id: `retro-sweep-sync-${sha(`retro-sweep-sync:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'retro-sweep-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the retro-sweep
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon.
 */
export async function retroSweepSyncPassBacklogItems(opts: RetroSweepSyncPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, RETRO_SWEEP_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : RETRO_SWEEP_SYNC_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, RETRO_SWEEP_SYNC_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: RetroSweepSyncPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldRetroSweepSyncPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = retroSweepSyncPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? RETRO_SWEEP_SYNC_BACKLOG_MAX_ITEMS, RETRO_SWEEP_SYNC_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
