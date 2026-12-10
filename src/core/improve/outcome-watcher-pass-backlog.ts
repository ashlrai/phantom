/**
 * Outcome-watcher pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. scanRealWorldOutcomes
 * (src/core/fleet/outcome-watcher.ts) is the daemon's real-world
 * outcome detector: inside the producer-maintenance block of
 * ancillary maintenance (foundry.outcomeWatcher-gated,
 * src/core/daemon/loop.ts) each pass enumerates the enrolled repos'
 * auto-merged proposals, inspects up to
 * MAX_OUTCOME_CANDIDATES_PER_PASS (25) merge windows for post-merge
 * reverts and follow-up fixes, and writes signed post-merge
 * observations — the adverse-outcome evidence judge calibration,
 * learned-skill credit and outcome-driven router weights consume.
 * The pass self-throttles to one real scan per 6h through the
 * monitoring cursor. Until outcome-watcher-pass-journal.ts its whole
 * OutcomeScan was awaited and dropped: a degraded source base, a
 * starved inspection backlog or a budget-cut pass looked identical
 * to a healthy quiet scan while the observation stream it feeds
 * silently thinned. Three degraded states never became work:
 *
 *  - sourceComplete:false covers the blindnesses the scan itself
 *    cannot distinguish in its return value: degraded judge-trace
 *    or proposal-store reads (every skip path funnels here — line
 *    `if (scan.skipped > 0) scan.sourceComplete = false`), a degraded
 *    monitoring cursor, and an internal catch. The detector then
 *    certifies "no adverse outcome" on evidence it never fully read.
 *  - candidateLimitReached:true means more inspectable merge windows
 *    survived the filters than the 25-per-pass bound allows — and
 *    because a degraded scan never re-arms the 6h throttle, the pass
 *    re-runs every maintenance tick yet still cannot drain the
 *    backlog.
 *  - skippedReason set ('ancillary-budget' | 'phase-cancelled')
 *    means the shared ancillary observation budget or a daemon stop
 *    cut the pass short — coverage that tick was partial, and a pass
 *    that keeps getting starved never catches up.
 *
 * appendOutcomeWatcherPass now writes one bounded
 * {v:1, at, state, signals[], detail} row per completed scan —
 * healthy passes included, throttled deferrals marked throttled=1 —
 * to <runsDir>/metrics/improve-outcome-watcher.jsonl, and
 * outcomeWatcherPassBacklogItems folds that journal into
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
 *    signal cell emits only at OUTCOME_WATCHER_MIN_PASSES adverse
 *    rows inside the window AND OUTCOME_WATCHER_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    OUTCOME_WATCHER_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the watcher has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring.
 *  - Outcome evidence stays with its owners: the reverts/followUps
 *    tallies a pass records are derivative counts of evidence other
 *    journals already carry — the signed post-merge observations the
 *    scan writes, the judge-trace stream, postmerge-backlog's
 *    recurring adverse-outcome folds — so this feed items only
 *    pass-health signals and never re-items outcome evidence.
 *  - NO STALL ITEM, deliberately: the stage runs inside
 *    producer-maintenance ancillary gated on foundry.outcomeWatcher,
 *    the maintenance cadence, the metered budget and the shared
 *    ancillary budget — designed silences this fold cannot see (the
 *    flag lives in fleet config the backlog does not read, a
 *    dry-run or stopped daemon journals nothing anywhere, and a
 *    budget-skipped stage writes no row by convention). Silence is
 *    a designed absence here, the same call the sibling pass feeds
 *    make for their gated jobs; the degraded journal and
 *    recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and its outcome-detection pipeline — items emit only when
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
 * in the window. A degraded scan never re-arms the 6h throttle, so a
 * persistent condition lands a row every maintenance tick (~5 min);
 * one clean scan re-arms the throttle and the rows stop. A day of
 * silence already means many missed ticks or a recovered condition.
 */
export const OUTCOME_WATCHER_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; throttled heartbeat rows keep the journal dense but small. */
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

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass keeps throwing before scanRealWorldOutcomes can report — the stage\'s dynamic import or call fails ahead of the scan\'s own internal catch, so every outcome-detection tally stays unmeasured',
    title: 'Real-world outcome watch keeps failing before reporting',
  },
  'pass-interrupted': {
    label: 'the pass keeps being cut short — the shared ancillary observation budget or a phase cancel stops the scan before it finishes its candidate set, so merge-window coverage that tick was partial',
    title: 'Real-world outcome watch keeps getting interrupted mid-scan',
  },
  'candidate-limit': {
    label: 'the pass keeps hitting candidateLimitReached — more inspectable merge windows survive the evidence filters than the 25-per-pass bound allows, and because a bounded scan never re-arms the 6h throttle the pass re-runs every maintenance tick yet still cannot drain the backlog',
    title: 'Real-world outcome watch backlog outgrows the per-pass bound',
  },
  'source-incomplete': {
    label: 'the pass keeps reporting sourceComplete:false — it could not fully account for its evidence base: a degraded judge-trace or proposal-store read (every skipped candidate funnels here), a degraded monitoring cursor, or an internal fault',
    title: 'Real-world outcome watch keeps losing its evidence base',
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
// Row contract — one pass row exactly as the journal's append function writes it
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
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: OutcomeWatcherPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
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
 * row decides whether the pass is alive and how it ended; a fresh
 * adverse row keeps its signal cells eligible and a fresh 'ok' row
 * suppresses them (the condition recovered). Throttled rows carry
 * no signals and count as clean heartbeats — honest, because the
 * throttle only engages after a completed clean scan re-armed it.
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
 * last week" and not "recovered". Recency is measured from the fold's
 * clock, not the newest row: rotating failure modes each stay
 * reportable while they keep occurring, where a "newest row must
 * carry the signal" rule would let the latest failure mode silence
 * the others; only a signal-free pass landing after the signal's
 * last sighting proves recovery.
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

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-outcome-watcher.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendOutcomeWatcherPass in src/core/improve/outcome-watcher-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed scanRealWorldOutcomes pass (src/core/fleet/outcome-watcher.ts) inside the producer-maintenance block of the daemon\'s ancillary maintenance (foundry.outcomeWatcher-gated, src/core/daemon/loop.ts). The pass enumerates the enrolled repos\' auto-merged proposals, inspects up to 25 merge windows per pass for post-merge reverts and follow-up fixes, writes signed post-merge observations, and self-throttles to one real scan per 6h through the monitoring cursor. Until the journal existed the pass\'s whole OutcomeScan was awaited and dropped: a degraded source base, a starved inspection backlog or a budget-cut pass looked identical to a healthy quiet scan while the observation stream feeding judge calibration and router weights silently thinned.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), the outcome watcher is not configured on this install (foundry.outcomeWatcher === false — the stage never runs and silence is expected, not a failure), the daemon is stopped or dry-running or its metered budget is exhausted (ancillary maintenance never reaches the stage and journals nothing anywhere), the shared ancillary budget keeps skipping the stage before its callback runs (the tick ledger\'s ancillary-skip audit owns that evidence), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

function signalKindText(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the real-world outcome watch — it keeps recording '${signal}'`
    : `the real-world outcome watch — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Real-world outcome watch keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: OutcomeWatcherPassFold, repo: string): string {
  const windowDays = Math.round(OUTCOME_WATCHER_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  const passErrorGuidance = accum.signal === 'pass-error'
    ? ' For \'pass-error\' the row\'s detail carries the thrown error text — find which leg failed ahead of the scan\'s own catch: the dynamic import of src/core/fleet/outcome-watcher.js (a module-load failure — check the file parses and its imports resolve) or an argument-evaluation throw in the stage wrapper (liveCfg.foundry access, the enrolled list). The scan itself cannot produce this row: scanRealWorldOutcomes catches every internal failure into sourceComplete:false, so a pass-error means the pass never reached its own error channel.'
    : '';
  const passInterruptedGuidance = accum.signal === 'pass-interrupted'
    ? ' For \'pass-interrupted\' read the row\'s skip= field: \'ancillary-budget\' means the shared 60-second ancillary observation budget (ANCILLARY_OBSERVATION_BUDGET_MS in src/core/fleet/ancillary-budget.ts) ran out before the scan finished — earlier stages consumed it or the per-candidate git inspections are too slow; \'phase-cancelled\' means the daemon\'s stop signal fired mid-scan. A persistent budget skip means outcome-watcher is starved by sibling stages or its own inspection cost — check the tick ledger\'s ancillary phase notes for which stages ran first and how long each took.'
    : '';
  const candidateLimitGuidance = accum.signal === 'candidate-limit'
    ? ' For \'candidate-limit\' check the inspectable backlog vs the bound: MAX_OUTCOME_CANDIDATES_PER_PASS is 25 (src/core/fleet/outcome-watcher.ts) and the production cursor mode rotates candidates through the monitoring cursor\'s outcome sweep — count how many applied proposals in the enrolled repos have realized merges inside the 30-day lookback (the inspectable set) versus how many rows per day the journal records scanned= tallies for; a growing gap means either the bound or the maintenance cadence needs raising, or merges are arriving faster than 25 inspections per scan can cover.'
    : '';
  const sourceIncompleteGuidance = accum.signal === 'source-incomplete'
    ? ' For \'source-incomplete\' the scan sets sourceComplete:false on every degraded return and the result cannot name which leg failed — narrow it from the row\'s detail tallies: skipped>0 with scanned=0 means the judge-trace or proposal-store reads degraded (readJudgeTraces requireComplete and listProposalsDetailed in src/core/fleet/outcome-watcher.ts — the same requireComplete reads the sibling backlogs watch), nonzero scanned with skipped tallies means individual candidate inspections failed (git errors, missing merge commits — check the skip= field absence and the per-candidate paths), and an internal catch also lands here — check the stage\'s console.warn and the tick ledger\'s ancillary lastError for a paired failure.'
    : '';
  return [
    `Phantom's real-world outcome watch on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${OUTCOME_WATCHER_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the post-merge outcome detector that feeds judge calibration and router weights is degraded while the daemon looks healthy.`,
    '',
    `The producer-maintenance block of ancillary maintenance (foundry.outcomeWatcher-gated, src/core/daemon/loop.ts) runs scanRealWorldOutcomes each pass: it enumerates the enrolled repos' auto-merged proposals, inspects up to 25 merge windows for reverts and follow-up fixes, writes signed post-merge observations, and self-throttles to one real scan per 6h. Its whole OutcomeScan used to be dropped: sourceComplete:false, candidateLimitReached and skippedReason never reached any surface, so a starved or failing outcome detector looked identical to a healthy pass over a quiet window. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'pass-error' find which leg threw ahead of the scan's own catch (the dynamic import or the stage wrapper); for 'pass-interrupted' determine whether the shared ancillary budget is starving the stage or stops are cancelling it mid-scan; for 'candidate-limit' compare the inspectable merge-window backlog against the 25-per-pass bound and the cursor's sweep cadence; for 'source-incomplete' determine which leg of the scan's evidence base failed — the judge-trace or proposal-store reads, the monitoring cursor, a per-candidate git inspection, or an internal fault — using the row's scanned/skipped tallies and the stage's own logging. Outcome tallies (reverts, followUps, the signed observations themselves) stay owned by the post-merge observation stream and postmerge-backlog, whose journals this feed deliberately does not re-item; a pass that deferred on its 6h throttle or scanned a quiet window is a designed absence that emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}${passErrorGuidance}${passInterruptedGuidance}${candidateLimitGuidance}${sourceIncompleteGuidance}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `outcome-watcher-degraded-${sha(`outcome-watcher-degraded:${state}`)}`;
  return {
    id,
    title: 'Real-world outcome watch pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's real-world outcome watch pass journal at metrics/improve-outcome-watcher.jsonl under the runs dir reads as '${state}' — the per-pass evidence the outcome detector writes can no longer be folded, so a starved or failing outcome pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by appendOutcomeWatcherPass in src/core/improve/outcome-watcher-pass-journal.ts inside the daemon\'s producer-maintenance ancillary block; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no outcome-watch pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no outcome-watch pass has ever completed on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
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
 * pass journal. Total: a missing journal yields no items (no outcome-
 * watch pass has been recorded — a clean empty source), an unreadable
 * or non-file journal yields the degraded-source item alone, and any
 * read or fold failure yields no items rather than throwing into
 * discovery. There is deliberately no stall item: the stage runs
 * inside producer-maintenance ancillary gated on foundry.outcomeWatcher,
 * the maintenance cadence, the metered budget and the shared
 * ancillary budget, so silence is a designed absence this fold cannot
 * distinguish from a quiet fleet or a stopped daemon.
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
