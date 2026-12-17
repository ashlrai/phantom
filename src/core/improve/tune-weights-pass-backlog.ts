/**
 * Tune-weights pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncTuneWeights
 * (src/core/router/tune-weights-sync.ts) is the daemon's
 * `tune-weights-sync` off-tick job on the self-improvement cadence
 * (every twentieth maintenance tick while selfImprove is armed,
 * launched in src/core/daemon/loop.ts): it runs the same
 * tuneRouterWeights fold `phm router tune --apply` performs by hand
 * over the bounded outcome, work-market and route-shadow reads and
 * appends the deduplicated router.weights.v1 proposals to
 * <runs>/metrics/router-weights.jsonl — the journal the
 * route-shadow-eval-sync's tune-weights shadow policy replays against
 * live route decide requests, so recorded proposals accrue the
 * prospective matched evidence a learned-weight promotion gate
 * requires. Until tune-weights-pass-journal.ts its whole {state,
 * ledgerState, journalState, sources, cohorts, weightsProposed,
 * appended, deduplicated} result was returned to the tick wrapper and
 * dropped except for the ok/degraded/skipped verdict the tick ledger
 * kept — and the sync's catch discarded its error text, so a dark
 * outcome fold, an unverifiable weights journal blocking every
 * append, a degraded side-ledger join inflating the merge evidence,
 * or a starved cohort fold looked identical to a healthy pass over an
 * unchanged evidence window.
 * appendTuneWeightsPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-tune-weights-sync.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — plus
 * 'pass-error' rows for passes that reported or threw a failure.
 * tuneWeightsSyncPassBacklogItems folds that journal into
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
 *    signal cell emits only at TUNE_WEIGHTS_SYNC_MIN_PASSES adverse
 *    rows inside the window AND TUNE_WEIGHTS_SYNC_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    TUNE_WEIGHTS_SYNC_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the pass has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed, off-tick maintenance is enabled and the
 *    tick count lands on the cadence — three designed silences this
 *    fold cannot see (the self-improvement flag lives in fleet config
 *    the backlog does not read, and a stopped daemon journals nothing
 *    anywhere). Silence is a designed absence here, the same call the
 *    sibling pass feeds make for their on-cadence jobs; the degraded
 *    journal and recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and its router-weight proposal evidence — items emit only
 *    when the backlog target's repository name is 'phantom', the same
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
  TUNE_WEIGHTS_PASS_JOURNAL_RELATIVE,
  TUNE_WEIGHTS_PASS_MAX_DETAIL_CHARS,
  TUNE_WEIGHTS_PASS_MAX_SIGNALS,
} from './tune-weights-pass-journal.js';
import {
  TUNE_WEIGHTS_ADVERSE_SOURCE_STATES,
  TUNE_WEIGHTS_SOURCE_NAMES,
  type TuneWeightsSourceName,
} from '../router/tune-weight-sources.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary (two primary cells, sixteen side sources, pass-level keys). */
export const TUNE_WEIGHTS_SYNC_BACKLOG_MAX_ITEMS = 12;
const TUNE_WEIGHTS_SYNC_ITEM_HARD_MAX = 24;
/** A signal cell emits only at this many adverse rows inside the window... */
export const TUNE_WEIGHTS_SYNC_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const TUNE_WEIGHTS_SYNC_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const TUNE_WEIGHTS_SYNC_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const TUNE_WEIGHTS_SYNC_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const TUNE_WEIGHTS_SYNC_TAIL_BYTES = 512 * 1024;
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
const TUNE_WEIGHTS_SYNC_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/**
 * The src-<name>-<state> vocabulary: 'ledger' and 'journal' are the
 * pass's two primary source cells (the jobs-ledger read behind the
 * cohorts and the weights journal gating every append); the sixteen
 * TuneWeightsSourceName entries are the side sources the fold joins —
 * enrichment and verdict evidence behind the cohort tallies, never
 * the fold's fact producers.
 */
type SourceName = 'ledger' | 'journal' | TuneWeightsSourceName;

const SOURCE_NAMES: readonly SourceName[] = ['ledger', 'journal', ...TUNE_WEIGHTS_SOURCE_NAMES];

/**
 * Per-source read states the writer signals on — the vocabulary
 * src-<name>-<state> draws from. The two primary cells keep their own
 * sets ('missing' is dark evidence there); every side source shares
 * the writer's adverse-state set — 'missing' on a side ledger is a
 * designed absence (the channel may simply have no evidence yet) and
 * never parses as a recurring cell.
 */
const SOURCE_STATES: Record<SourceName, ReadonlySet<string>> = {
  ledger: new Set(['missing', 'unreadable', 'not-file', 'too-large']),
  journal: new Set(['unreadable', 'not-file', 'too-large']),
  ...Object.fromEntries(
    TUNE_WEIGHTS_SOURCE_NAMES.map((name) => [name, TUNE_WEIGHTS_ADVERSE_SOURCE_STATES]),
  ) as Record<TuneWeightsSourceName, ReadonlySet<string>>,
};

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass reported state:\'error\' or threw before reporting — an unexpected failure inside the tune-weights sync (the outcome fold, the cohort build, the journal dedup read or the append)',
    title: 'Tune-weights pass keeps failing before reporting',
  },
  'empty-cohorts': {
    label: 'the outcome fold read cleanly yet produced zero (work_class, lane) cohorts — either the fleet is genuinely idle or the ledger dialect drifted past what the outcome fold recognizes, and the pass cannot tell those apart',
    title: 'Tune-weights fold keeps reading zero cohorts',
  },
};

/**
 * Per-source descriptions for src-<name>-<state> signals: the ledger's
 * path, what evidence it carries, and its short name for titles. The
 * sixteen side sources mirror TUNE_WEIGHTS_SOURCE_NAMES — the outcome
 * fold's evidence block first, then tune's own market/shadow reads.
 */
const SOURCE_LABELS: Record<SourceName, { path: string; role: string; short: string }> = {
  ledger: {
    path: 'metrics/jobs.jsonl and the side-ledger joins readRouterOutcomes folds',
    role: 'the fleet job-outcome ledger — the weight cohorts\' only evidence',
    short: 'the jobs ledger',
  },
  journal: {
    path: 'metrics/router-weights.jsonl',
    role: 'the proposal journal whose dedup read gates every append — an unreadable or non-file journal makes recorded proposal keys unverifiable, so nothing records while the write boundary is broken',
    short: 'the weights journal',
  },
  eval: {
    path: 'eval/passk/lane-scores.json under the ASHLR home',
    role: 'the eval.lane-scores.v1 projection behind every outcome\'s pass^k — a degraded read nulls passk evidence across all cohorts',
    short: 'the lane-scores projection',
  },
  spend: {
    path: 'metrics/api-spend.jsonl under the runs dir',
    role: 'the recorded spend ledger that fills cost_usd where the jobs-ledger cost stayed null',
    short: 'the api-spend ledger',
  },
  market: {
    path: 'metrics/work-market.jsonl under the runs dir (the outcome fold\'s market join)',
    role: 'the work-market ledger whose route_decision rows fill market-derived work_class and the per-outcome market verdict fields',
    short: 'the outcome fold\'s work-market read',
  },
  emptyTags: {
    path: 'metrics/empty-tags.jsonl under the runs dir',
    role: 'the job.empty-tag.v1 triage ledger — recorded WHY tags for jobs that finished empty',
    short: 'the empty-tags ledger',
  },
  dupcheck: {
    path: 'metrics/dupcheck.jsonl under the runs dir',
    role: 'the pre-launch duplicate screen\'s standing decisions and already_done confirmations joined onto member outcomes',
    short: 'the dupcheck ledger',
  },
  mergeEvents: {
    path: 'metrics/merge-events.jsonl under the runs dir',
    role: 'the merge-queue check-failure and standing blocker-stage journal joined through each outcome\'s PR claim',
    short: 'the merge-events ledger',
  },
  redMaster: {
    path: 'metrics/red-master.jsonl under the runs dir',
    role: 'the merge pipeline\'s red-default-branch incident journal — recorded culprit merges join as breakage evidence',
    short: 'the red-master journal',
  },
  revertLedger: {
    path: 'improve/revert-outcomes.jsonl under the ASHLR home',
    role: 'the fleet-reverts scan ledger — recorded reverts mark held merges reverted so merge rates stay honest',
    short: 'the revert-outcomes ledger',
  },
  authority: {
    path: 'authority/ledger.jsonl under the ASHLR home',
    role: 'the authority ledger\'s verified evidence index — a broken chain leaves post-break reverts invisible to the merge tallies',
    short: 'the authority ledger',
  },
  reward: {
    path: 'metrics/reward-signals.jsonl under the ASHLR home',
    role: 'the reward-signal substrate\'s per-job resolved-outcome rows — verdicts and cost figures the bounded jobs tail dropped',
    short: 'the reward-signals ledger',
  },
  launchCost: {
    path: 'metrics/launch-cost.jsonl under the runs dir',
    role: 'the fleet.launch-cost.v1 journal — recorded launch resource peaks joined by launch id',
    short: 'the launch-cost ledger',
  },
  crossReview: {
    path: 'fleet/cross-review.jsonl under the ASHLR home',
    role: 'the cross-model review verdict journal — approve/reject evidence joined through standing PR claims',
    short: 'the cross-review ledger',
  },
  reviewSignal: {
    path: 'devin/review-signals.jsonl under the ASHLR home',
    role: 'the Devin review-gate observation journal — recorded findings counts joined through standing PR claims',
    short: 'the review-signals ledger',
  },
  jobCost: {
    path: 'metrics/job-cost-model.jsonl under the runs dir',
    role: 'the ops-side modeled cost journal — modeled value estimates, never billed spend',
    short: 'the job-cost-model ledger',
  },
  workMarket: {
    path: 'metrics/work-market.jsonl under the runs dir (tune\'s own bounded-tail read)',
    role: 'the route_decision attribution fallback the cohort build joins when jobs rows carry no work_class — a dark read can starve cohorts the jobs ledger could have attributed',
    short: 'tune\'s work-market read',
  },
  routeShadow: {
    path: 'metrics/route.shadow.jsonl under the runs dir',
    role: 'the route.shadow.v1 advisory evaluations behind each cohort\'s shadow block — recorded shadow_lane picks vs live answers',
    short: 'the route-shadow ledger',
  },
};

const SOURCE_STATE_TEXT: Record<string, string> = {
  missing: 'reports \'missing\' — no file exists at the resolved path',
  unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
  'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
  'too-large': 'reports \'too-large\' — the ledger exceeds the bounded read',
  broken: 'reports \'broken\' — the authority chain failed verification past a prefix, so post-break reverts stay invisible',
  degraded: 'reports \'degraded\' — the projection failed its contract checks, so its fields read as unknown',
};

export interface TuneWeightsSyncPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-tune-weights-sync.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-tune-weights-sync.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default TUNE_WEIGHTS_SYNC_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default TUNE_WEIGHTS_SYNC_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface TuneWeightsSyncPassRow {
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
function projectRow(value: unknown): TuneWeightsSyncPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > TUNE_WEIGHTS_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > TUNE_WEIGHTS_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as TuneWeightsSyncPassRow['state'],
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

export interface TuneWeightsSyncPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: TuneWeightsSyncPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: TuneWeightsSyncPassRow | null;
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
export function foldTuneWeightsSyncPasses(
  rows: readonly TuneWeightsSyncPassRow[],
  nowMs: number,
  windowMs: number,
): TuneWeightsSyncPassFold {
  const fold: TuneWeightsSyncPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + TUNE_WEIGHTS_SYNC_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: TuneWeightsSyncPassRow | null = null;
  let newestClean: TuneWeightsSyncPassRow | null = null;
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
export function tuneWeightsSyncPassCells(fold: TuneWeightsSyncPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - TUNE_WEIGHTS_SYNC_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < TUNE_WEIGHTS_SYNC_MIN_PASSES || accum.days.size < TUNE_WEIGHTS_SYNC_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-tune-weights-sync.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendTuneWeightsPass / appendTuneWeightsPassError in src/core/improve/tune-weights-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncTuneWeights (src/core/router/tune-weights-sync.ts), the daemon\'s tune-weights-sync off-tick job that runs the same tuneRouterWeights fold `phm router tune --apply` performs by hand over the bounded outcome, work-market and route-shadow reads and appends the deduplicated router.weights.v1 proposals to metrics/router-weights.jsonl — the journal the route-shadow-eval-sync\'s tune-weights shadow policy replays against live route decide requests, accruing the prospective matched evidence a learned-weight promotion gate requires — on the self-improvement cadence. Until the journal existed the pass\'s whole result was dropped except for the tick ledger\'s ok/degraded/skipped verdict: a dark outcome fold, an unverifiable weights journal, a degraded side-ledger join or a starved cohort fold looked identical to a healthy pass over an unchanged evidence window. Each row\'s detail carries the pass\'s tallies plus every side source\'s reported read state (`src=eval:healthy spend:read ...`, `+T` marking a clipped tail), so a degraded join reads differently from a healthy one even before its signal recurs.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the tune-weights-sync job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet is genuinely idle (for \'empty-cohorts\' verify metrics/jobs.jsonl really has no in-window outcome rows carrying an attributable lane and work class — a quiet fleet and a dialect drift both fold to zero cohorts, so count recognizable cohort-bearing outcomes in the retained tail directly; refused cohorts below min_sample still count as cohorts, so sparse-but-real traffic does not trip this cell), the missing weights journal simply has no evidence yet on this install (first run — the pass appends against the clean empty ledger, a designed absence the writer does not signal), a missing side ledger simply has no evidence yet either (the eval never ran, no review was recorded, the reaper never fired — \'missing\' on a side source is a designed absence the writer does not signal; only a present-but-broken read signals), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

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
    return `the tune-weights pass — ${spec.path} (${spec.role}) ${SOURCE_STATE_TEXT[parts.state] ?? `reports '${parts.state}'`}, so that evidence never joined the fold`;
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the tune-weights pass — it keeps recording '${signal}'`
    : `the tune-weights pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const spec = SOURCE_LABELS[parts.name];
    const stateWord = parts.state === 'missing' ? 'missing'
      : parts.state === 'unreadable' ? 'unreadable'
      : parts.state === 'too-large' ? 'too large'
      : parts.state === 'broken' ? 'broken'
      : parts.state === 'degraded' ? 'degraded' : 'not a regular file';
    return `Tune-weights fold keeps finding ${spec.short} ${stateWord}`.slice(0, MAX_TITLE_CHARS);
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Tune-weights fold keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: TuneWeightsSyncPassFold, repo: string): string {
  const windowDays = Math.round(TUNE_WEIGHTS_SYNC_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled learned-weight proposal pass on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${TUNE_WEIGHTS_SYNC_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the router.weights.v1 proposal pipeline is degraded while the daemon looks healthy.`,
    '',
    `The tune-weights-sync off-tick job (syncTuneWeights in src/core/router/tune-weights-sync.ts, launched from src/core/daemon/loop.ts on the self-improvement cadence) runs the same tuneRouterWeights fold \`phm router tune --apply\` performs by hand over the bounded outcome, work-market and route-shadow reads and appends the deduplicated proposals to metrics/router-weights.jsonl — the journal the route-shadow-eval-sync's tune-weights shadow policy replays against live route decide requests, accruing the prospective matched evidence a learned-weight promotion gate requires — so a dark fold or journal starves every future weight proposal. Until appendTuneWeightsPass journaled each pass the tick wrapper kept only the ok/degraded/skipped verdict — every degraded state the sync computed was discarded — and a reported 'error' carried no failure text at all. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for a 'src-ledger-*' signal reproduce the outcome fold's jobs-ledger read — check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs for the daemon process vs this read), the metrics/ directory, file ownership and mode (readRouterOutcomes' bounded read refuses symlinks, non-regular files and oversized ledgers — a directory at the path reports 'not-file', a permission or custody failure 'unreadable', an oversized file 'too-large'), and whether the producing fleet jobs are actually landing (count outcome rows under the resolved metrics/jobs.jsonl directly — a persistent 'missing' means either the producer never ran on this install or the runs dir resolves differently for the daemon); for 'src-journal-*' check metrics/router-weights.jsonl the same way — the dedup read is a bounded tail and the writer opens it 0600 O_APPEND|O_NOFOLLOW, so 'unreadable'/'not-file'/'too-large' means the append gate is refusing while computed proposals go unrecorded; for a 'src-<source>-*' side-source signal reproduce that source's read — the row's detail carries every source's reported state (\`src=eval:healthy spend:read ...\`) and \`phm router tune --json\` prints the same inputs.evidence block, so compare the named cell against a direct read of the ledger path in the signal's own description (the ASHLR-home ledgers resolve under ASHLR_HOME else ~/.ashlr, the runs-dir ledgers under $ASHLR_RUNS_DIR else ~/.ashlr-runs — the same resolution checks apply: symlinks, non-regular files, unstable reads and oversize all refuse; 'broken' is the authority chain's verified-prefix cutoff and 'degraded' is the lane-scores projection failing its contract, neither a tail-read state); for 'empty-cohorts' count recognizable cohort-bearing outcome rows in the retained jobs.jsonl tail — outcomes need an attributable lane and a work class (recorded or market-derived) to form a cohort, so verify metrics/work-market.jsonl route_decision rows still carry work_class and chosen_lane the fold can join; for 'pass-error' find which call threw inside syncTuneWeights — the bounded error text rides the row's detail. A designed absence — a missing weights journal on first run (the pass appends against the clean empty ledger), a missing side ledger with no evidence yet (the eval never ran, no review recorded, the reaper never fired), an unchanged evidence window's dedup hit (appended:0 with deduplicated tallies is the mechanism working), cohorts refused on sparse evidence (below min_sample resolved outcomes or a zero pool merge rate still count as cohorts), self-improvement off — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `tune-weights-sync-degraded-${sha(`tune-weights-sync-degraded:${state}`)}`;
  return {
    id,
    title: 'Tune-weights pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's tune-weights pass journal at metrics/improve-tune-weights-sync.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled learned-weight proposal pass writes can no longer be folded, so a degraded or dead router.weights.v1 pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendTuneWeightsPass functions in src/core/improve/tune-weights-pass-journal.ts inside the daemon\'s tune-weights-sync off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no tune-weights pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'router-weights',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: TuneWeightsSyncPassFold, repo: string): CloudBacklogItem {
  return {
    id: `tune-weights-sync-${sha(`tune-weights-sync:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'router-weights',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the tune-weights
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon.
 */
export async function tuneWeightsSyncPassBacklogItems(opts: TuneWeightsSyncPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, TUNE_WEIGHTS_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : TUNE_WEIGHTS_SYNC_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, TUNE_WEIGHTS_SYNC_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: TuneWeightsSyncPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldTuneWeightsSyncPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = tuneWeightsSyncPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? TUNE_WEIGHTS_SYNC_BACKLOG_MAX_ITEMS, TUNE_WEIGHTS_SYNC_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
