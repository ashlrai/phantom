/**
 * Swapout producer pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncSwapoutSamples
 * (src/core/fleet/swapout-sync.ts) is the daemon's `swapout-sync`
 * off-tick job on EVERY resident tick (launched in
 * src/core/daemon/loop.ts outside the selfImprove cadence, since it
 * is host evidence rather than queue work): it reads the bridge's
 * latest memstat.json sample, dedups it by sampled_at against the
 * metrics/swapout-rate.jsonl ledger tail and appends the
 * fleet.swapout-sample.v1 row — the only writer of the tuning ledger
 * lane-autopilot's MEMORY_GUARD constants name ("tune from
 * metrics/swapout-rate.jsonl"), read back by `phm fleet vitals`'s
 * swapout_rate section, the console's memory-guard card and
 * memory-backlog's pressure/withheld-raise folds. Until
 * swapout-pass-journal.ts its whole {state, memstatState,
 * ledgerState, ledgerTruncated, sampledAt, appended, duplicate}
 * result was returned to the tick wrapper and dropped except for the
 * ok/degraded/skipped verdict the tick ledger kept — and a reported
 * 'error' carried no failure text at all, so a missing or degraded
 * memstat producer file, a hollow sample document, an unreadable
 * dedup ledger blocking every append, or a stalled sample timestamp
 * recording 'ok' on duplicates forever looked identical to a healthy
 * pass folding the bridge's cadence.
 * appendSwapoutPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-swapout-sync.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — plus
 * 'pass-error' rows for passes that reported or threw a failure.
 * swapoutSyncPassBacklogItems folds that journal into
 * discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no process, host
 *    probe or network is touched. A missing journal is a clean empty
 *    source — the writer creates it lazily on the first pass; an
 *    unreadable or non-file one yields the degraded-source item
 *    alone rather than folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at SWAPOUT_SYNC_MIN_PASSES adverse rows
 *    inside the window AND SWAPOUT_SYNC_MIN_DAYS distinct UTC days,
 *    only while the signal's last sighting sits inside the
 *    SWAPOUT_SYNC_SIGNAL_RECENT_HOURS recency bound, and only while
 *    no signal-free pass has landed after that sighting — a
 *    condition the pass has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring. Any signal string the writer records folds
 *    — the src-<name>-<state> cells get their named titles, and a
 *    pass-level key outside the label table still emits under its
 *    own recorded name.
 *  - NO STALL ITEM, deliberately: the pass launches on every
 *    resident tick while off-tick maintenance is enabled — two
 *    designed silences this fold cannot see (a stopped daemon
 *    journals nothing anywhere, and an install whose bridge never
 *    produces memstat.json still journals its designed-absence
 *    rows). Silence is a designed absence here, the same call the
 *    sibling pass feeds make for their on-cadence jobs; the
 *    degraded journal and recurring-signal cells are the whole
 *    feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and its host-memory evidence — items emit only when the
 *    backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling feeds apply. Dedup is
 *    downstream: the item id hashes the signal key, never the
 *    counts or timestamps, so a refresh re-derives the same id and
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
  SWAPOUT_PASS_JOURNAL_RELATIVE,
  SWAPOUT_PASS_MAX_DETAIL_CHARS,
  SWAPOUT_PASS_MAX_SIGNALS,
} from './swapout-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const SWAPOUT_SYNC_BACKLOG_MAX_ITEMS = 8;
const SWAPOUT_SYNC_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const SWAPOUT_SYNC_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const SWAPOUT_SYNC_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const SWAPOUT_SYNC_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every resident tick, so a day of
 * silence already means the producer stopped, recovered, or the
 * daemon went quiet.
 */
export const SWAPOUT_SYNC_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per resident tick keeps about five days inside this. */
const SWAPOUT_SYNC_TAIL_BYTES = 512 * 1024;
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
const SWAPOUT_SYNC_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** The two source cells the writer's src-<name>-<state> signals name. */
type SourceName = 'memstat' | 'ledger';

const SOURCE_NAMES: readonly SourceName[] = ['memstat', 'ledger'];

/** Per-source read states the writer signals on — the vocabulary src-<name>-<state> draws from. */
const SOURCE_STATES: Record<SourceName, ReadonlySet<string>> = {
  memstat: new Set(['missing', 'degraded']),
  ledger: new Set(['unreadable', 'not-file']),
};

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass reported state:\'error\' or threw before reporting — an unexpected failure or a failed swapout-rate append inside the sync',
    title: 'Swapout sync pass keeps failing',
  },
  'memstat-no-measurement': {
    label: 'memstat.json parsed but carried no usable measurement — no timestamp, every stat field null, or a timestamp beyond the future-skew bound, so the producer writes hollow samples while every pass records a quiet skip',
    title: 'Memstat producer keeps writing hollow samples',
  },
  'ledger-blocked': {
    label: 'the pass reported \'ledger-blocked\' without a usable ledger read state — dedup unverifiable, so the valid sample was refused recording and the specific cause went unreported',
    title: 'Swapout sync keeps finding the ledger blocked',
  },
  'sample-stale': {
    label: 'the recorded sample\'s own timestamp is over a day old while the pass keeps reading a healthy memstat — the bridge producer stalled or the host slept past the bound, and every pass records \'ok\' on the same deduped timestamp so the ledger stops growing',
    title: 'Swapout sample keeps arriving stale',
  },
};

/**
 * Per-source descriptions for src-<name>-<state> signals: the file's
 * path, what evidence it carries, and its short name for titles.
 */
const SOURCE_LABELS: Record<SourceName, { path: string; role: string; short: string }> = {
  memstat: {
    path: 'memstat.json under the runs dir',
    role: 'the bridge\'s latest host memory sample — the pass\'s only measurement source, written by host machinery outside this repo',
    short: 'the memstat file',
  },
  ledger: {
    path: 'metrics/swapout-rate.jsonl under the runs dir',
    role: 'the dedup ledger and the tuning ledger itself — without a readable seen-set a valid sample is refused recording rather than risk a duplicate row',
    short: 'the swapout ledger',
  },
};

const SOURCE_STATE_TEXT: Record<string, string> = {
  missing: 'reports \'missing\' — no file exists at the resolved path',
  degraded: 'reports \'degraded\' — the file is unreadable, oversized or unparseable',
  unreadable: 'reports \'unreadable\' — a permission, custody, symlink or torn-environment failure',
  'not-file': 'reports \'not-file\' — a directory or other non-file sits at the path',
};

export interface SwapoutSyncPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-swapout-sync.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-swapout-sync.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default SWAPOUT_SYNC_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default SWAPOUT_SYNC_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface SwapoutSyncPassRow {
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
function projectRow(value: unknown): SwapoutSyncPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > SWAPOUT_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > SWAPOUT_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as SwapoutSyncPassRow['state'],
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

export interface SwapoutSyncPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: SwapoutSyncPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: SwapoutSyncPassRow | null;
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
export function foldSwapoutSyncPasses(
  rows: readonly SwapoutSyncPassRow[],
  nowMs: number,
  windowMs: number,
): SwapoutSyncPassFold {
  const fold: SwapoutSyncPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + SWAPOUT_SYNC_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: SwapoutSyncPassRow | null = null;
  let newestClean: SwapoutSyncPassRow | null = null;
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
export function swapoutSyncPassCells(fold: SwapoutSyncPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - SWAPOUT_SYNC_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < SWAPOUT_SYNC_MIN_PASSES || accum.days.size < SWAPOUT_SYNC_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-swapout-sync.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendSwapoutPass / appendSwapoutPassError in src/core/improve/swapout-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncSwapoutSamples (src/core/fleet/swapout-sync.ts), the daemon\'s swapout-sync off-tick job on every resident tick that reads the bridge\'s latest memstat.json sample, dedups it by sampled_at against the metrics/swapout-rate.jsonl ledger tail and appends the fleet.swapout-sample.v1 row — the only writer of the tuning ledger lane-autopilot\'s MEMORY_GUARD constants name ("tune from metrics/swapout-rate.jsonl"), read back by `phm fleet vitals`\'s swapout_rate section, the console\'s memory-guard card and the memory-backlog feed\'s pressure/withheld-raise folds. Until the journal existed the pass\'s whole result was dropped except for the tick ledger\'s ok/degraded/skipped verdict, and a reported \'error\' carried no failure text at all: a missing or degraded memstat producer file, a hollow sample document, an unreadable dedup ledger blocking every append, or a stalled sample timestamp recording \'ok\' on duplicates forever looked identical to a healthy pass folding the bridge\'s cadence.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), off-tick maintenance is disabled or the daemon stopped (the swapout-sync job launches only while off-tick maintenance is enabled — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), this install legitimately has no memstat producer (the bridge is host machinery outside this repo — on a host without it \'src-memstat-missing\' recurs by design; verify with `phm host memory` whether the live view shows the same gap before treating it as breakage), the host was off or asleep past the staleness bound (a laptop fleet host that shuts down still journals nothing while down — the signal only accrues while the daemon keeps ticking, so confirm the producer resumed sampling when the host came back), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned bridge/dispatcher machinery under contrib/mac and ~/.ashlr-runs/bin — report no-change and name the evidence).';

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
    return `the swapout pass — ${spec.path} (${spec.role}) ${SOURCE_STATE_TEXT[parts.state] ?? `reports '${parts.state}'`}, so the pass could not use it`;
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the swapout pass — it keeps recording '${signal}'`
    : `the swapout pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const spec = SOURCE_LABELS[parts.name];
    const stateWord = parts.state === 'missing' ? 'missing'
      : parts.state === 'degraded' ? 'degraded' : 'unreadable';
    return `Swapout fold keeps finding ${spec.short} ${stateWord}`.slice(0, MAX_TITLE_CHARS);
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Swapout fold keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: SwapoutSyncPassFold, repo: string): string {
  const windowDays = Math.round(SWAPOUT_SYNC_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled host-memory sync on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${SWAPOUT_SYNC_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the swapout-rate evidence pipeline is degraded while the daemon looks healthy.`,
    '',
    `The swapout-sync off-tick job (syncSwapoutSamples in src/core/fleet/swapout-sync.ts, launched from src/core/daemon/loop.ts on every resident tick) reads the bridge's latest memstat.json sample, dedups it by sampled_at against the metrics/swapout-rate.jsonl ledger tail and appends the fleet.swapout-sample.v1 row — the only writer of the tuning ledger lane-autopilot's MEMORY_GUARD constants name ("tune from metrics/swapout-rate.jsonl"), read back by \`phm fleet vitals\`'s swapout_rate section, the console's memory-guard card and the memory-backlog feed's pressure/withheld-raise folds, so a dead memstat producer, a hollow sample document, a blocked dedup ledger or a stalled sample timestamp starves every memory-pressure consumer while each pass still records ok or a bare skipped verdict. Until appendSwapoutPass journaled each pass the tick wrapper kept only the ok/degraded/skipped verdict — every degraded state the sync computed was discarded — and a reported 'error' carried no failure text at all. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for a 'src-memstat-*' signal reproduce the memstat read — check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs for the daemon process vs this read), the file's ownership and mode (readSource refuses symlinks and non-regular files), and whether the host bridge actually produces memstat.json on this install — \`phm host memory\` shows the same file's live verdict, and on a host without the bridge 'missing' is a designed absence rather than breakage; for 'memstat-no-measurement' inspect the document itself — it parsed but carried no usable timestamp or stat fields, or a timestamp beyond the future-skew bound, so the producer is writing a hollow sample; for 'src-ledger-*'/'ledger-blocked' check metrics/swapout-rate.jsonl the same way — the writer opens it 0600 O_APPEND|O_NOFOLLOW and an unreadable or non-file ledger refuses every append while the phase can still record ok, so the tuning ledger stops growing under a green verdict (the sibling memory-backlog feed reads the same ledger's recorded samples — check whether it already names the cause); for 'sample-stale' compare the detail lines' sampledAt values across consecutive pass rows — a frozen timestamp means the bridge stopped advancing its sample while the file still parses, so every pass dedups the same row and appends nothing; for 'pass-error' the detail carries the sync's own bounded error text — a failed append or mkdir under the runs dir, or a module-level failure the catch-all reported. A designed absence — a missing first-run ledger, an already-recorded duplicate sample, off-tick maintenance off — emits no signal and still journals its tallies. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `swapout-pass-degraded-${sha(`swapout-pass-degraded:${state}`)}`;
  return {
    id,
    title: 'Swapout pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's swapout pass journal at metrics/improve-swapout-sync.jsonl under the runs dir reads as '${state}' — the per-pass evidence the host-memory producer writes can no longer be folded, so a degraded or dead swapout pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendSwapoutPass functions in src/core/improve/swapout-pass-journal.ts inside the daemon\'s swapout-sync off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no swapout pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'swapout-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: SwapoutSyncPassFold, repo: string): CloudBacklogItem {
  return {
    id: `swapout-pass-${sha(`swapout-pass:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'swapout-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the swapout pass
 * journal. Total: a missing journal yields no items (no pass has been
 * recorded — a clean empty source), an unreadable or non-file journal
 * yields the degraded-source item alone, and any read or fold failure
 * yields no items rather than throwing into discovery. There is
 * deliberately no stall item: the pass launches on every resident
 * tick while off-tick maintenance is enabled, so silence is a
 * designed absence this fold cannot distinguish from a stopped
 * daemon.
 */
export async function swapoutSyncPassBacklogItems(opts: SwapoutSyncPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, SWAPOUT_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : SWAPOUT_SYNC_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, SWAPOUT_SYNC_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: SwapoutSyncPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldSwapoutSyncPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = swapoutSyncPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? SWAPOUT_SYNC_BACKLOG_MAX_ITEMS, SWAPOUT_SYNC_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
