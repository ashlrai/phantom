/**
 * Outcome-watcher pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. scanRealWorldOutcomes
 * (src/core/fleet/outcome-watcher.ts) is the resident daemon's
 * ancillary-stage real-world outcome detector — the foundry.
 * outcomeWatcher gate, DEFAULT ON — which scans each merged judge
 * trace's repo history for a reverting commit or a near-term
 * overlapping fix and records the finding as a signed post-merge
 * observation (fleet/post-merge-observations.jsonl): the adverse
 * outcome evidence judge calibration, learned routing's revert
 * discount and the post-merge backlog feeds all consume. Until
 * outcome-watcher-pass-journal.ts its whole OutcomeScan result —
 * {scanned, reverts, followUps, skipped, throttled, sourceComplete,
 * candidateLimitReached, incompleteSources, recordFailures,
 * skippedReason} — was discarded by the ancillary stage: only a
 * thrown pass reached noteAncillaryFailure, so a scan whose
 * judge-trace, proposals-inbox, enrollment or monitoring-cursor
 * reads kept reporting degraded (the pass's own sourceComplete:false)
 * looked identical to a healthy quiet window, and detected
 * reverts/follow-ups the observations ledger refused with its
 * 'failed' disposition left no tally anywhere. Because a degraded
 * pass never refreshes the 6h throttle, the watcher re-scans every
 * eligible maintenance tick until a clean pass lands — exactly the
 * recurrence this feed makes visible. appendOutcomeWatcherPass now
 * writes one bounded {v:1, at, state, signals[], detail} row per
 * completed scan to <runsDir>/metrics/improve-outcome-watcher.jsonl —
 * healthy scans included, so the journal doubles as the pass's
 * heartbeat — plus 'pass-error' rows for passes that threw before
 * reporting; throttled and budget-interrupted passes journal nothing
 * (designed absences). outcomeWatcherPassBacklogItems folds that
 * journal into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the writer
 *    creates it lazily on the first scan; an unreadable or non-file
 *    one yields the degraded-source item alone rather than folding
 *    partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at OUTCOME_WATCHER_MIN_PASSES adverse
 *    rows inside the window AND OUTCOME_WATCHER_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    OUTCOME_WATCHER_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free scan has landed after that sighting — a
 *    condition the watcher has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring.
 *  - NO STALL ITEM, deliberately: the stage launches only while the
 *    daemon runs non-dry-run producer maintenance with the
 *    foundry.outcomeWatcher gate on (DEFAULT ON) — designed silences
 *    this fold cannot see (a disabled gate, a stopped daemon, a host
 *    whose maintenance cadence never fires). Silence is a designed
 *    absence here, the same call the sibling pass feeds make for
 *    their on-cadence jobs; the degraded journal and recurring-signal
 *    cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and its outcome-detection pipeline — items emit only when
 *    the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling feeds apply. Dedup is downstream:
 *    the item id hashes the signal key, never the counts or
 *    timestamps, so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; a scan that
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
  OUTCOME_WATCHER_PASS_JOURNAL_RELATIVE,
  OUTCOME_WATCHER_PASS_MAX_DETAIL_CHARS,
  OUTCOME_WATCHER_PASS_MAX_SIGNALS,
} from './outcome-watcher-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const OUTCOME_WATCHER_BACKLOG_MAX_ITEMS = 8;
const OUTCOME_WATCHER_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const OUTCOME_WATCHER_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const OUTCOME_WATCHER_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const OUTCOME_WATCHER_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. A degraded scan re-runs every eligible maintenance
 * tick, so a day of silence already means the condition recovered or
 * the watcher stopped being invoked.
 */
export const OUTCOME_WATCHER_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per scan keeps months inside this. */
const OUTCOME_WATCHER_TAIL_BYTES = 512 * 1024;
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
const OUTCOME_WATCHER_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/**
 * Human-facing descriptions for every signal key the writer emits:
 * what evidence went dark or was refused, used across kind text,
 * titles and prompts. Unknown keys (a future writer vocabulary this
 * fold has not learned) still fold as cells with generic text —
 * recorded, never guessed.
 */
const SIGNAL_LABELS: Record<string, { kind: string; title: string }> = {
  'pass-error': {
    kind: 'the outcome-watcher pass threw before reporting — an unexpected failure inside the ancillary stage (the module load or the scan itself)',
    title: 'Outcome-watcher pass keeps failing before reporting',
  },
  'src-enrollment': {
    kind: 'the enrollment check found a canonical enrolled repo path missing or non-canonical, so the pass refused before scanning any candidate',
    title: 'Outcome-watcher keeps refusing on enrollment',
  },
  'src-judge-traces': {
    kind: 'the judge-trace ledger read reported degraded or incomplete sourceQuality, so merged-trace candidates were withheld from the sweep',
    title: 'Outcome-watcher keeps finding judge traces degraded',
  },
  'src-proposals': {
    kind: 'the applied-proposals read reported incomplete or degraded, so proposal-derived candidates were withheld (production mode returns early)',
    title: 'Outcome-watcher keeps finding the proposals inbox degraded',
  },
  'src-monitoring-cursor': {
    kind: 'the monitoring cursor read reported degraded, so sweep pagination could not be trusted and the pass returned before scanning',
    title: 'Outcome-watcher keeps finding the monitoring cursor degraded',
  },
  'src-cursor-persist': {
    kind: 'a monitoring-cursor write was refused, so sweep progress could not be recorded and the pass aborted or marked the candidate incomplete',
    title: 'Outcome-watcher keeps failing to persist its cursor',
  },
  'src-observations-ledger': {
    kind: 'detected reverts or follow-ups were refused by the post-merge observations ledger with its \'failed\' disposition — outcome evidence found but never persisted',
    title: 'Outcome-watcher keeps losing detected outcomes',
  },
  'candidate-limit': {
    kind: 'the non-production candidate bound truncated the sweep — more applied proposals with realized merges sit inside the lookback than one pass can select',
    title: 'Outcome-watcher keeps hitting its candidate bound',
  },
};

export interface OutcomeWatcherPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-outcome-watcher.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-outcome-watcher.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default OUTCOME_WATCHER_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default OUTCOME_WATCHER_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface OutcomeWatcherPassRow {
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
function projectRow(value: unknown): OutcomeWatcherPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > OUTCOME_WATCHER_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > OUTCOME_WATCHER_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as OutcomeWatcherPassRow['state'],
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

export interface OutcomeWatcherPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the watcher is alive and how it ended. */
  newest: OutcomeWatcherPassRow | null;
  /** Newest signal-free ('ok') row — a clean scan newer than a signal's last sighting is recovery evidence. */
  newestClean: OutcomeWatcherPassRow | null;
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
 * row decides whether the watcher is alive and how it ended; a fresh
 * adverse row keeps its signal cells eligible and a fresh 'ok' row
 * suppresses them (the condition recovered).
 */
export function foldOutcomeWatcherPasses(
  rows: readonly OutcomeWatcherPassRow[],
  nowMs: number,
  windowMs: number,
): OutcomeWatcherPassFold {
  const fold: OutcomeWatcherPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + OUTCOME_WATCHER_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: OutcomeWatcherPassRow | null = null;
  let newestClean: OutcomeWatcherPassRow | null = null;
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
 * silence the others; only a signal-free scan landing after the
 * signal's last sighting proves recovery.
 */
export function outcomeWatcherPassCells(fold: OutcomeWatcherPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - OUTCOME_WATCHER_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < OUTCOME_WATCHER_MIN_PASSES || accum.days.size < OUTCOME_WATCHER_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-outcome-watcher.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendOutcomeWatcherPass / appendOutcomeWatcherPassError in src/core/improve/outcome-watcher-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed scan of scanRealWorldOutcomes (src/core/fleet/outcome-watcher.ts), the resident daemon\'s ancillary-stage real-world outcome detector (the foundry.outcomeWatcher gate, DEFAULT ON): it scans each merged judge trace\'s repo history for a reverting commit or near-term overlapping fix and records signed post-merge observations to fleet/post-merge-observations.jsonl — the adverse outcome evidence judge calibration, learned routing\'s revert discount and the post-merge backlog feeds consume. Until the journal existed the ancillary stage discarded the whole OutcomeScan result: a degraded evidence read, a saturated candidate bound or refused observation writes looked identical to a healthy quiet window, and only a thrown pass surfaced anywhere.';

const NO_CHANGE = 'If the condition was a bounded incident the later scans recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), the outcomeWatcher gate was turned off or the daemon stopped (the stage launches only while foundry.outcomeWatcher is on — default ON — inside producer maintenance, so deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet genuinely has no merged proposals inside the lookback (an idle install scans zero candidates by design — verify applied proposals with realized merges exist under the proposals store before treating silence as breakage), the missing journal simply has no evidence yet on this install (first scan — the writer creates it lazily, a designed absence), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

function signalKindText(signal: string): string {
  const spec = SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the outcome-watcher pass — it keeps recording '${signal}'`
    : `the outcome-watcher pass — ${spec.kind}`;
}

function signalTitle(signal: string): string {
  const spec = SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Outcome-watcher pass keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: OutcomeWatcherPassFold, repo: string): string {
  const windowDays = Math.round(OUTCOME_WATCHER_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's real-world outcome watcher on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse scan row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${OUTCOME_WATCHER_SIGNAL_RECENT_HOURS} hours with no clean scan since, so the fleet's post-merge outcome evidence — the reverts, regressions and follow-up fixes that correct the judge's moment-of-merge verdict — is being lost or censored while the daemon looks healthy.`,
    '',
    `The outcome-watcher ancillary stage (scanRealWorldOutcomes in src/core/fleet/outcome-watcher.ts, launched inside runAncillaryMaintenance's shared observation budget in src/core/daemon/loop.ts under the foundry.outcomeWatcher gate — DEFAULT ON) folds merged judge traces and applied proposals into post-merge-window inspections and appends signed observations to fleet/post-merge-observations.jsonl on a self-throttled 6h cadence through the monitoring cursor — the evidence judge calibration, learned routing's revert discount and postMergeBacklogItems all read, so a dark channel here poisons every downstream outcome tally. Until appendOutcomeWatcherPass journaled each scan the stage kept only a thrown pass's noteAncillaryFailure record — every degraded state the scan computed was discarded. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} scan row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for a 'src-judge-traces' signal reproduce the judge-trace read — check the traces journal's day partitions under the Phantom state dir, its sourceQuality fields, and whether merged outcome rows still land where readJudgeTraces looks; for 'src-proposals' check the proposals inbox read (listProposalsDetailed's complete/sourceState — an oversized or torn inbox degrades it); for 'src-enrollment' check which enrolled repo path fails canonicalEnrollmentPath or existsSync — the stage passes the tick's already-canonical enrolled set, so a miss means a repo vanished mid-tick or the enrollment registry drifted; for 'src-monitoring-cursor' and 'src-cursor-persist' inspect the monitoring cursor store the watcher paginates through (loadMonitoringCursor/saveMonitoringCursor under the state dir — a degraded read or refused write stalls the sweep exactly like a lost page); for 'src-observations-ledger' check fleet/post-merge-observations.jsonl — the writer refuses appends on lock contention, an oversized or invalid ledger, or custody failures, and each refusal drops a detected revert or follow-up; for 'candidate-limit' count applied proposals with realized merges inside the 30-day lookback — the bound only fires outside production cursor mode. A designed absence — a throttled pass (the 6h cadence), an ancillary-budget interruption (the tick phase ledger records the skip), outcomeWatcher disabled, an idle fleet — emits no signal and journals no row. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `outcome-watcher-degraded-${sha(`outcome-watcher-degraded:${state}`)}`;
  return {
    id,
    title: 'Outcome-watcher pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's outcome-watcher pass journal at metrics/improve-outcome-watcher.jsonl under the runs dir reads as '${state}' — the per-scan evidence the real-world outcome detector writes can no longer be folded, so a degraded or dead outcome-detection pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendOutcomeWatcherPass functions in src/core/improve/outcome-watcher-pass-journal.ts inside the daemon\'s ancillary outcome-watcher stage; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no scan has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no outcome-watcher scan has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'outcome-watcher',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: OutcomeWatcherPassFold, repo: string): CloudBacklogItem {
  return {
    id: `outcome-watcher-${sha(`outcome-watcher:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'outcome-watcher',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the outcome-watcher
 * pass journal. Total: a missing journal yields no items (no scan has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the stage launches only while the
 * daemon runs producer maintenance with the outcomeWatcher gate on,
 * so silence is a designed absence this fold cannot distinguish from
 * a dead daemon.
 */
export async function outcomeWatcherPassBacklogItems(opts: OutcomeWatcherPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, OUTCOME_WATCHER_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : OUTCOME_WATCHER_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, OUTCOME_WATCHER_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: OutcomeWatcherPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldOutcomeWatcherPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = outcomeWatcherPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? OUTCOME_WATCHER_BACKLOG_MAX_ITEMS, OUTCOME_WATCHER_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
