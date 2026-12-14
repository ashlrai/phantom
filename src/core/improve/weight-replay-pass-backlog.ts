/**
 * Weight-replay pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncWeightReplay
 * (src/core/router/weight-replay-sync.ts) is the daemon's
 * `weight-replay-sync` off-tick job on the self-improvement cadence
 * (every twentieth maintenance tick while selfImprove is armed, launched
 * in src/core/daemon/loop.ts): it folds the same bounded outcome
 * projection `phm eval dataset` uses into a router-eval.v1 dataset,
 * replays the learned weight table `phm fleet router-weights` proposes,
 * the recorded tune-weights journal table and the complete builtin
 * policy suite (logged, strict-pool, cheapest, hold-all)
 * through evaluateRouterPolicy, and appends
 * one `router.weight-replay.v1` row to
 * <runs>/metrics/router-weight-replay.jsonl — the counterfactual verdict
 * outcome-driven router tuning (docs/router/tune.md) and
 * `phm eval router --policy weights` surface as latest_replay. Until
 * weight-replay-pass-journal.ts its whole {state, ledgerState,
 * journalState, journalTruncated, datasetJobs, evidenceSha, sources,
 * appended, duplicate} result was returned to the tick wrapper and dropped except
 * for the ok/degraded/skipped verdict the tick ledger kept — and a
 * reported 'error' carried no failure text at all, so a dead outcome
 * fold, an unverifiable replay journal or a starved dataset fold looked
 * identical to a healthy pass over an unchanged evidence window.
 * appendWeightReplayPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-weight-replay-sync.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — plus
 * 'pass-error' rows for passes that reported or threw a failure.
 * weightReplaySyncPassBacklogItems folds that journal into
 * discoverBacklog. The writer also classifies 'src-<source>-<state>'
 * signals for the fifteen side sources the replay row reports
 * (WEIGHT_REPLAY_SOURCE_NAMES — the outcome fold's fourteen side
 * ledgers plus the recorded tune-weights journal read) on
 * present-but-broken reads only: 'missing' on a side ledger is a
 * designed absence, the learn-propose convention.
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
 *    signal cell emits only at WEIGHT_REPLAY_SYNC_MIN_PASSES adverse
 *    rows inside the window AND WEIGHT_REPLAY_SYNC_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    WEIGHT_REPLAY_SYNC_SIGNAL_RECENT_HOURS recency bound, and only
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
 *    dir and its router-weight replay evidence — items emit only when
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
import {
  WEIGHT_REPLAY_ADVERSE_SOURCE_STATES,
  WEIGHT_REPLAY_SOURCE_NAMES,
  type WeightReplaySourceName,
} from '../router/weight-replay-sources.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  WEIGHT_REPLAY_PASS_JOURNAL_RELATIVE,
  WEIGHT_REPLAY_PASS_MAX_DETAIL_CHARS,
  WEIGHT_REPLAY_PASS_MAX_SIGNALS,
} from './weight-replay-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const WEIGHT_REPLAY_SYNC_BACKLOG_MAX_ITEMS = 12;
const WEIGHT_REPLAY_SYNC_ITEM_HARD_MAX = 24;
/** A signal cell emits only at this many adverse rows inside the window... */
export const WEIGHT_REPLAY_SYNC_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const WEIGHT_REPLAY_SYNC_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const WEIGHT_REPLAY_SYNC_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const WEIGHT_REPLAY_SYNC_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const WEIGHT_REPLAY_SYNC_TAIL_BYTES = 512 * 1024;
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
const WEIGHT_REPLAY_SYNC_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/**
 * The src-<name>-<state> vocabulary: 'ledger' and 'journal' are the
 * pass's two primary source cells (the jobs-ledger read behind the
 * dataset fold and the replay journal gating every append); the
 * fifteen WeightReplaySourceName entries are the side sources the
 * replay row reports — enrichment and verdict evidence behind the
 * replayed outcomes, never the fold's fact producers.
 */
type SourceName = 'ledger' | 'journal' | WeightReplaySourceName;

const SOURCE_NAMES: readonly SourceName[] = ['ledger', 'journal', ...WEIGHT_REPLAY_SOURCE_NAMES];

/**
 * Per-source read states the writer signals on — the vocabulary
 * src-<name>-<state> draws from. The two primary cells keep their own
 * sets ('missing' is dark evidence on the ledger); every side source
 * shares the writer's adverse-state set — 'missing' on a side ledger
 * is a designed absence (the channel may simply have no evidence yet)
 * and never parses as a recurring cell.
 */
const SOURCE_STATES: Record<SourceName, ReadonlySet<string>> = {
  ledger: new Set(['missing', 'unreadable', 'not-file', 'too-large']),
  journal: new Set(['unreadable', 'not-file']),
  ...Object.fromEntries(
    WEIGHT_REPLAY_SOURCE_NAMES.map((name) => [name, WEIGHT_REPLAY_ADVERSE_SOURCE_STATES]),
  ) as Record<WeightReplaySourceName, ReadonlySet<string>>,
};

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass reported state:\'error\' or threw before reporting — an unexpected failure inside the weight-replay sync (the outcome fold, the row build, the journal dedup read or the append)',
    title: 'Weight-replay pass keeps failing before reporting',
  },
  'empty-dataset': {
    label: 'the outcome fold read cleanly yet produced zero dataset jobs — either the fleet is genuinely idle or the ledger dialect drifted past what the router-eval dataset fold recognizes, and the pass cannot tell those apart',
    title: 'Weight-replay fold keeps reading zero dataset jobs',
  },
};

/**
 * Per-source descriptions for src-<name>-<state> signals: the ledger's
 * path, what evidence it carries, and its short name for titles.
 */
const SOURCE_LABELS: Record<SourceName, { path: string; role: string; short: string }> = {
  ledger: {
    path: 'metrics/jobs.jsonl and the side-ledger joins readRouterOutcomes folds',
    role: 'the fleet job-outcome ledger — the replay dataset\'s only evidence',
    short: 'the jobs ledger',
  },
  journal: {
    path: 'metrics/router-weight-replay.jsonl',
    role: 'the replay journal whose bounded tail read gates every append — content-hash dedup is unverifiable without it',
    short: 'the replay journal',
  },
  eval: {
    path: 'eval/passk/lane-scores.json under the ASHLR home',
    role: 'the eval.lane-scores.v1 projection behind every outcome\'s pass^k — a degraded read nulls passk evidence across the replayed outcomes',
    short: 'the lane-scores projection',
  },
  spend: {
    path: 'metrics/api-spend.jsonl under the runs dir',
    role: 'the recorded spend ledger that fills cost_usd where the jobs-ledger cost stayed null',
    short: 'the api-spend ledger',
  },
  market: {
    path: 'metrics/work-market.jsonl under the runs dir (the outcome fold\'s market join)',
    role: 'the work-market ledger whose route_decision rows fill market_lane, market_preferred and the market-derived work_class — a dark join drops the fallback arm dataset jobs need and suppresses the empty-dataset verdict',
    short: 'the outcome fold\'s work-market read',
  },
  empty_tags: {
    path: 'metrics/empty-tags.jsonl under the runs dir',
    role: 'the job.empty-tag.v1 triage ledger — recorded WHY tags for jobs that finished empty',
    short: 'the empty-tags ledger',
  },
  dupcheck: {
    path: 'metrics/dupcheck.jsonl under the runs dir',
    role: 'the pre-launch duplicate screen\'s standing decisions and already_done confirmations joined onto member outcomes',
    short: 'the dupcheck ledger',
  },
  merge_events: {
    path: 'metrics/merge-events.jsonl under the runs dir',
    role: 'the merge-queue check-failure and standing blocker-stage journal joined through each outcome\'s PR claim',
    short: 'the merge-events ledger',
  },
  red_master: {
    path: 'metrics/red-master.jsonl under the runs dir',
    role: 'the merge pipeline\'s red-default-branch incident journal — recorded culprit merges join as breakage evidence',
    short: 'the red-master journal',
  },
  revert_ledger: {
    path: 'improve/revert-outcomes.jsonl under the ASHLR home',
    role: 'the fleet-reverts scan ledger — recorded reverts mark held merges reverted so the replayed merge verdicts stay honest',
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
  launch_cost: {
    path: 'metrics/launch-cost.jsonl under the runs dir',
    role: 'the fleet.launch-cost.v1 journal — recorded launch resource peaks joined by launch id',
    short: 'the launch-cost ledger',
  },
  cross_review: {
    path: 'fleet/cross-review.jsonl under the ASHLR home',
    role: 'the cross-model review verdict journal — approve/reject evidence joined through standing PR claims',
    short: 'the cross-review ledger',
  },
  review_signal: {
    path: 'devin/review-signals.jsonl under the ASHLR home',
    role: 'the Devin review-gate observation journal — recorded findings counts joined through standing PR claims',
    short: 'the review-signals ledger',
  },
  job_cost: {
    path: 'metrics/job-cost-model.jsonl under the runs dir',
    role: 'the ops-side modeled cost journal — modeled value estimates, never billed spend',
    short: 'the job-cost-model ledger',
  },
  router_weights: {
    path: 'metrics/router-weights.jsonl under the runs dir (the recorded tune-weights proposal journal)',
    role: 'the router.weights.v1 proposal table the tune_weights policy slice replays — a present-but-broken read leaves that slice null while the other policies still score',
    short: 'the router-weights journal',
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

export interface WeightReplaySyncPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-weight-replay-sync.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-weight-replay-sync.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default WEIGHT_REPLAY_SYNC_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default WEIGHT_REPLAY_SYNC_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface WeightReplaySyncPassRow {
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
function projectRow(value: unknown): WeightReplaySyncPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > WEIGHT_REPLAY_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > WEIGHT_REPLAY_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as WeightReplaySyncPassRow['state'],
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

export interface WeightReplaySyncPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: WeightReplaySyncPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: WeightReplaySyncPassRow | null;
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
export function foldWeightReplaySyncPasses(
  rows: readonly WeightReplaySyncPassRow[],
  nowMs: number,
  windowMs: number,
): WeightReplaySyncPassFold {
  const fold: WeightReplaySyncPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + WEIGHT_REPLAY_SYNC_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: WeightReplaySyncPassRow | null = null;
  let newestClean: WeightReplaySyncPassRow | null = null;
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
export function weightReplaySyncPassCells(fold: WeightReplaySyncPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - WEIGHT_REPLAY_SYNC_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < WEIGHT_REPLAY_SYNC_MIN_PASSES || accum.days.size < WEIGHT_REPLAY_SYNC_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-weight-replay-sync.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendWeightReplayPass / appendWeightReplayPassError in src/core/improve/weight-replay-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncWeightReplay (src/core/router/weight-replay-sync.ts), the daemon\'s weight-replay-sync off-tick job that folds the bounded outcome projection into a router-eval.v1 dataset, replays the learned weight table, the recorded tune-weights journal table and the complete builtin policy suite (logged, strict-pool, cheapest, hold-all) through evaluateRouterPolicy, and journals the comparison as router.weight-replay.v1 rows on the self-improvement cadence — the counterfactual verdict `phm fleet router-weights` surfaces as latest_replay and outcome-driven router tuning reads. Until the journal existed the pass\'s whole result was dropped except for the tick ledger\'s ok/degraded/skipped verdict, and a reported \'error\' carried no failure text: a dark outcome fold, an unverifiable replay journal, a degraded side-ledger join or a starved dataset fold looked identical to a healthy pass over an unchanged evidence window. Each row\'s detail carries the pass\'s tallies plus every side source\'s reported read state (`src=eval:healthy spend:read ...`, `+T` marking a clipped tail), so a degraded join reads differently from a healthy one even before its signal recurs.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the weight-replay-sync job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet is genuinely idle (for \'empty-dataset\' verify metrics/jobs.jsonl really has no in-window outcome rows the dataset fold recognizes — a quiet fleet and a dialect drift both fold to zero, so count recognizable job ids in the retained tail directly), the missing replay journal simply has no evidence yet on this install (first run — the pass appends against the clean empty ledger, a designed absence the writer does not signal), a missing side ledger simply has no evidence yet either (the eval never ran, no review was recorded, no tune proposal was ever recorded — \'missing\' on a side source is a designed absence the writer does not signal; only a present-but-broken read signals), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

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
    return `the weight-replay pass — ${spec.path} (${spec.role}) ${SOURCE_STATE_TEXT[parts.state] ?? `reports '${parts.state}'`}, so that evidence never joined the replay`;
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the weight-replay pass — it keeps recording '${signal}'`
    : `the weight-replay pass — ${spec.label}`;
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
    return `Weight-replay fold keeps finding ${spec.short} ${stateWord}`.slice(0, MAX_TITLE_CHARS);
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Weight-replay fold keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: WeightReplaySyncPassFold, repo: string): string {
  const windowDays = Math.round(WEIGHT_REPLAY_SYNC_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled learned-weight replay on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${WEIGHT_REPLAY_SYNC_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the counterfactual router-weight evidence pipeline is degraded while the daemon looks healthy.`,
    '',
    `The weight-replay-sync off-tick job (syncWeightReplay in src/core/router/weight-replay-sync.ts, launched from src/core/daemon/loop.ts on the self-improvement cadence) folds the bounded outcome projection into a router-eval.v1 dataset, replays the learned weight table, the recorded tune-weights journal table and the complete builtin policy suite through evaluateRouterPolicy, and appends router.weight-replay.v1 rows to metrics/router-weight-replay.jsonl — the verdict \`phm fleet router-weights\` surfaces as latest_replay and outcome-driven router tuning reads, so a dark fold or journal starves every future replay verdict. Until appendWeightReplayPass journaled each pass the tick wrapper kept only the ok/degraded/skipped verdict — every degraded state the sync computed was discarded — and a reported 'error' carried no failure text at all. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for a 'src-ledger-*' signal reproduce the outcome fold's jobs-ledger read — check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs for the daemon process vs this read), the metrics/ directory, file ownership and mode (readRouterOutcomes' bounded read refuses symlinks, non-regular files and oversized ledgers — a directory at the path reports 'not-file', a permission or custody failure 'unreadable', an oversized file 'too-large'), and whether the producing fleet jobs are actually landing (count outcome rows under the resolved metrics/jobs.jsonl directly — a persistent 'missing' means either the producer never ran on this install or the runs dir resolves differently for the daemon); for 'src-journal-*' check metrics/router-weight-replay.jsonl the same way — the writer opens it 0600 O_APPEND|O_NOFOLLOW and the dedup read is a bounded tail, so 'unreadable'/'not-file' means the append gate is refusing while recorded rows sit frozen; for a 'src-<source>-*' side-source signal reproduce that source's read — the row's detail carries every source's reported state (\`src=eval:healthy spend:read ...\`) and the newest router.weight-replay.v1 row's own sources/truncated_sources block reports the same cells, so compare the named cell against a direct read of the ledger path in the signal's own description (the ASHLR-home ledgers resolve under ASHLR_HOME else ~/.ashlr, the runs-dir ledgers under $ASHLR_RUNS_DIR else ~/.ashlr-runs — the same resolution checks apply: symlinks, non-regular files, unstable reads and oversize all refuse; 'broken' is the authority chain's verified-prefix cutoff and 'degraded' is the lane-scores projection failing its contract, neither a tail-read state; 'router_weights' is the recorded tune-weights proposal journal whose dark read leaves the tune_weights policy slice null); for 'empty-dataset' count recognizable outcome rows in the retained jobs.jsonl tail and check whether the ledger's row dialect still matches what the router-eval dataset fold recognizes — and whether the market join read cleanly, since a dark market read suppresses this verdict rather than double-counting it; for 'pass-error' find which call threw inside syncWeightReplay — the bounded error text rides the row's detail. A designed absence — a missing replay journal on first run (the pass appends against the clean empty ledger), content-hash dedup on an unchanged evidence window, a missing side ledger with no evidence yet, self-improvement off — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `weight-replay-sync-degraded-${sha(`weight-replay-sync-degraded:${state}`)}`;
  return {
    id,
    title: 'Weight-replay pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's weight-replay pass journal at metrics/improve-weight-replay-sync.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled learned-weight replay writes can no longer be folded, so a degraded or dead counterfactual router-weight pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendWeightReplayPass functions in src/core/improve/weight-replay-pass-journal.ts inside the daemon\'s weight-replay-sync off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no weight-replay pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'weight-replay',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: WeightReplaySyncPassFold, repo: string): CloudBacklogItem {
  return {
    id: `weight-replay-sync-${sha(`weight-replay-sync:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'weight-replay',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the weight-replay
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon.
 */
export async function weightReplaySyncPassBacklogItems(opts: WeightReplaySyncPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, WEIGHT_REPLAY_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : WEIGHT_REPLAY_SYNC_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, WEIGHT_REPLAY_SYNC_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: WeightReplaySyncPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldWeightReplaySyncPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = weightReplaySyncPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? WEIGHT_REPLAY_SYNC_BACKLOG_MAX_ITEMS, WEIGHT_REPLAY_SYNC_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
