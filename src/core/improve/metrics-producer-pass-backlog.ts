/**
 * Metrics-producer pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. Six daemon off-tick jobs on the self-improvement
 * cadence (every twentieth maintenance tick while selfImprove is
 * armed, launched together in src/core/daemon/loop.ts) fold fleet,
 * outside, session and rating evidence into the outcome metrics every
 * scoring and routing consumer reads: `reward-sync` (src/core/metrics/reward-feed.ts) folds
 * the jobs-ledger tail plus api-spend costs into
 * $ASHLR_HOME/metrics/reward-signals.jsonl — the reward substrate
 * router calibration, the eval harness and `phm router outcomes` join;
 * `pr-telemetry-sync` (src/core/metrics/pr-lifecycle.ts),
 * `session-telemetry-sync` (src/core/metrics/session-lifecycle.ts),
 * `outside-pr-telemetry-sync` (src/core/metrics/outside-pr-lifecycle.ts),
 * `tool-telemetry-sync` (src/core/metrics/tool-lifecycle.ts) and
 * `pr-rating-sync` (src/core/metrics/pr-rating-sync.ts → pr-rating.ts)
 * fold the jobs-ledger tail, the outside-PR outcomes journal, the
 * Verse session event logs and unjudged pr.merged rows into
 * pr.opened/pr.merged/pr.reverted, session.started/session.ended/
 * usage, tool.called and sampled pr.rated rows in
 * metrics/events.jsonl — the channel
 * scoring.quality(),
 * the metrics-quality proposals, the UCB1 allocator and the telemetry
 * backlog feeds read. Each sync's whole verdict — state, per-source
 * read states, fold and write tallies — was dropped by the tick
 * wrapper except for the ok/error bit, so a dark evidence pipeline, a
 * dead telemetry-journal dedup read, recordEvent refusals at the write
 * boundary or reward-writer conflicts all looked identical to a
 * healthy pass over a quiet window. appendMetricsProducerPass now
 * writes one bounded {v:1, at, state, signals[], detail} row per
 * completed pass to <runsDir>/metrics/improve-<job>.jsonl — one
 * journal per producer so each keeps its own heartbeat — plus
 * 'pass-error' rows for passes that reported or threw a failure.
 * metricsProducerPassBacklogItems folds those journals into
 * discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Each journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the writer
 *    creates it lazily on the first pass; an unreadable or non-file
 *    one yields that producer's degraded-source item alone rather
 *    than folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    (producer, signal) cell emits only at METRICS_PRODUCER_MIN_PASSES
 *    adverse rows inside the window AND METRICS_PRODUCER_MIN_DAYS
 *    distinct UTC days, only while the signal's last sighting sits
 *    inside the METRICS_PRODUCER_SIGNAL_RECENT_HOURS recency bound,
 *    and only while no signal-free pass has landed after that sighting
 *    in the SAME producer's journal — a condition that producer has
 *    since recovered from never queues a session, and one producer's
 *    clean pass never masks another's recurring failure.
 *  - NO STALL ITEM, deliberately: the passes launch only while
 *    selfImprove is armed, off-tick maintenance is enabled and the
 *    tick count lands on the cadence — three designed silences this
 *    fold cannot see (the self-improvement flag lives in fleet config
 *    the backlog does not read, and a stopped daemon journals nothing
 *    anywhere). Silence is a designed absence here, the same call
 *    learn-propose-pass-backlog makes; the degraded journal and
 *    recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journals describe this install's runs
 *    dir and Ashlr home ledgers, which maintain this repository's
 *    outcome evidence — items emit only when the backlog target's
 *    repository name is 'phantom', the same last-segment rule the
 *    sibling feeds apply. Dedup is downstream: the item id hashes the
 *    producer and signal key, never the counts or timestamps, so a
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
  METRICS_PRODUCER_NAMES,
  METRICS_PRODUCER_PASS_MAX_DETAIL_CHARS,
  METRICS_PRODUCER_PASS_MAX_SIGNALS,
  metricsProducerPassJournalRelative,
  type MetricsProducerName,
} from './metrics-producer-pass-journal.js';

/** Items one call may emit; the (producer × signal) space is bounded by the writer's vocabulary. */
export const METRICS_PRODUCER_BACKLOG_MAX_ITEMS = 12;
const METRICS_PRODUCER_ITEM_HARD_MAX = 30;
/** A cell emits only at this many adverse rows inside the window... */
export const METRICS_PRODUCER_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const METRICS_PRODUCER_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const METRICS_PRODUCER_WINDOW_HOURS = 168;
/**
 * A cell's last adverse row must sit inside this recency bound to emit
 * — "still occurring recently", not merely recurring somewhere in the
 * window. The passes run every twentieth self-improvement tick, so a
 * day of silence already means many missed cadences or a recovered
 * condition.
 */
export const METRICS_PRODUCER_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read per journal; one row per cadence pass keeps months inside this. */
const METRICS_PRODUCER_TAIL_BYTES = 512 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the journals are this install's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** Longest signal key kept as a cell identity — mirrors the writer's bound. */
const MAX_SIGNAL_CHARS = 96;
/** Example detail lines quoted per cell inside one prompt. */
const MAX_EXAMPLE_DETAILS = 2;
/** Per-example character bound after scrubbing. */
const MAX_EXAMPLE_CHARS = 160;
/** Clock skew tolerated for rows timestamped just past the read instant. */
const METRICS_PRODUCER_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);
/** Every adverse source state the writer can emit, plus the designed ones it never signals but may record in detail. */
const SOURCE_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file', 'not-dir', 'too-large', 'not-read']);

// ---------------------------------------------------------------------------
// Producer registry — one entry per journaled pass, carrying the human
// labels the prompts and titles need. Signal keys stay producer-relative
// inside each journal; cells below are keyed (producer, signal).
// ---------------------------------------------------------------------------

interface ProducerSourceLabel {
  /** Evidence path the source reads, for prompts. */
  path: string;
  /** What the source carries, for prompts. */
  role: string;
  /** Short name for titles. */
  short: string;
  /** Per-state explanation for src-<name>-<state> prompts. */
  stateText: Record<string, string>;
}

interface ProducerSpec {
  /** Daemon job name — the improve-<name>.jsonl journal suffix and cell identity. */
  name: MetricsProducerName;
  /** Human name for titles/prompts. */
  label: string;
  /** Sync function + module, for reproduction guidance. */
  sync: string;
  /** Ledger the pass writes, for prompts. */
  writes: string;
  /** Evidence sources the pass reads, keyed by the src- signal's <name>. */
  sources: Record<string, ProducerSourceLabel>;
  /** Human text for the pass-level and count signals this producer can emit. */
  signalText: Record<string, { kind: string; title: string }>;
}

const PRODUCERS: readonly ProducerSpec[] = [
  {
    name: 'reward-sync',
    label: 'reward-signal fold',
    sync: 'syncRewardSignalsFromJobsLedger in src/core/metrics/reward-feed.ts',
    writes: '$ASHLR_HOME/metrics/reward-signals.jsonl — the reward substrate router calibration (`phm router-calibration`), the eval harness and `phm router outcomes` read',
    sources: {
      jobs: {
        path: 'metrics/jobs.jsonl under the runs dir',
        role: 'the fleet job-outcome ledger — the fold\'s primary evidence',
        short: 'the jobs ledger',
        stateText: {
          missing: 'reports \'missing\' — no file exists at the resolved path',
          unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
          'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
          'too-large': 'reports \'too-large\' — the ledger exceeds the bounded tail read',
        },
      },
      spend: {
        path: 'the api-spend ledger under the runs dir',
        role: 'costUsd joins for reward rows — a degraded read strips cost evidence, never blocks the fold',
        short: 'the api-spend ledger',
        stateText: {
          unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
          'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
          'too-large': 'reports \'too-large\' — the ledger exceeds the bounded tail read',
        },
      },
    },
    signalText: {
      'pass-error': {
        kind: 'the reward-sync pass reported state:\'error\' or threw before reporting — a contract violation or module failure inside the job',
        title: 'Reward-signal fold keeps failing before reporting',
      },
      'invalid-rows': {
        kind: 'the reward writer refused folded candidates — reward-signal.v1 contract violations mean evidence reached the write boundary and was dropped',
        title: 'Reward-signal fold keeps dropping candidates at the write boundary',
      },
      'conflicts-rows': {
        kind: 'the reward batch writer refused jobIds whose recorded outcomes conflicted — the same job resolved differently across passes, a jobs-ledger inconsistency',
        title: 'Reward-signal fold keeps refusing conflicting outcomes',
      },
    },
  },
  {
    name: 'pr-telemetry-sync',
    label: 'PR-lifecycle telemetry fold',
    sync: 'syncPrLifecycleTelemetry in src/core/metrics/pr-lifecycle.ts',
    writes: 'pr.opened/pr.merged/pr.reverted rows in metrics/events.jsonl — the PR outcome channel scoring.quality() and the telemetry feeds read',
    sources: {
      jobs: {
        path: 'metrics/jobs.jsonl under the runs dir',
        role: 'the fleet job-outcome ledger — the fold\'s primary evidence',
        short: 'the jobs ledger',
        stateText: {
          missing: 'reports \'missing\' — no file exists at the resolved path',
          unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
          'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
          'too-large': 'reports \'too-large\' — the ledger exceeds the bounded tail read',
        },
      },
    },
    signalText: {
      'pass-error': {
        kind: 'the pr-telemetry-sync pass reported state:\'error\' or \'telemetry-unreadable\' — the events journal read-back failed so dedup cannot run — or threw before reporting',
        title: 'PR-lifecycle telemetry fold keeps failing',
      },
      'invalid-rows': {
        kind: 'recordEvent refused folded candidates — telemetry contract or secret-shape violations dropped pr.* evidence at the write boundary',
        title: 'PR-lifecycle telemetry fold keeps dropping candidates at the write boundary',
      },
    },
  },
  {
    name: 'session-telemetry-sync',
    label: 'session/usage telemetry fold',
    sync: 'syncSessionLifecycleTelemetry in src/core/metrics/session-lifecycle.ts',
    writes: 'session.started/session.ended/usage rows in metrics/events.jsonl — the run-lifecycle channel the scoring rollup and UCB1 allocator read',
    sources: {
      jobs: {
        path: 'metrics/jobs.jsonl under the runs dir',
        role: 'the fleet job-outcome ledger — the fold\'s primary evidence',
        short: 'the jobs ledger',
        stateText: {
          missing: 'reports \'missing\' — no file exists at the resolved path',
          unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
          'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
          'too-large': 'reports \'too-large\' — the ledger exceeds the bounded tail read',
        },
      },
      spend: {
        path: 'the api-spend ledger under the runs dir',
        role: 'costUsd joins for usage rows — a degraded read strips cost evidence, never blocks the fold',
        short: 'the api-spend ledger',
        stateText: {
          unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
          'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
          'too-large': 'reports \'too-large\' — the ledger exceeds the bounded tail read',
        },
      },
      market: {
        path: 'metrics/work-market.jsonl under the runs dir',
        role: 'taskType joins for usage rows — a degraded read strips task-class evidence, never blocks the fold',
        short: 'the work-market ledger',
        stateText: {
          unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
          'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
          'too-large': 'reports \'too-large\' — the ledger exceeds the bounded tail read',
        },
      },
    },
    signalText: {
      'pass-error': {
        kind: 'the session-telemetry-sync pass reported state:\'error\' or \'telemetry-unreadable\' — the events journal read-back failed so dedup cannot run — or threw before reporting',
        title: 'Session/usage telemetry fold keeps failing',
      },
      'invalid-rows': {
        kind: 'recordEvent refused folded candidates — telemetry contract or secret-shape violations dropped session/usage evidence at the write boundary',
        title: 'Session/usage telemetry fold keeps dropping candidates at the write boundary',
      },
    },
  },
  {
    name: 'outside-pr-telemetry-sync',
    label: 'outside-PR telemetry fold',
    sync: 'syncOutsidePrLifecycleTelemetry in src/core/metrics/outside-pr-lifecycle.ts',
    writes: 'pr.opened/pr.merged/pr.reverted rows in metrics/events.jsonl — the community-merge half of the outcome channel',
    sources: {
      outsideJournal: {
        path: 'the outside-PR outcomes journal under the runs dir',
        role: 'cloud-scheduler outside-PR merge evidence — legitimately absent on an install that has never synced one',
        short: 'the outside-PR outcomes journal',
        stateText: {
          unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
          'not-file': 'reports \'not-file\' — a directory or other non-file sits at the journal path',
          'too-large': 'reports \'too-large\' — the journal exceeds the bounded tail read',
        },
      },
    },
    signalText: {
      'pass-error': {
        kind: 'the outside-pr-telemetry-sync pass reported state:\'error\' or \'telemetry-unreadable\' — the events journal read-back failed so dedup cannot run — or threw before reporting',
        title: 'Outside-PR telemetry fold keeps failing',
      },
      'invalid-rows': {
        kind: 'recordEvent refused folded candidates — telemetry contract or secret-shape violations dropped outside-PR pr.* evidence at the write boundary',
        title: 'Outside-PR telemetry fold keeps dropping candidates at the write boundary',
      },
      'ignored-rows': {
        kind: 'journal lines failed the outcome-row contract or carried an unusable receipt stamp — upstream dialect drift the fold counted but could not use',
        title: 'Outside-PR telemetry fold keeps ignoring journal rows',
      },
    },
  },
  {
    name: 'tool-telemetry-sync',
    label: 'tool-call telemetry fold',
    sync: 'syncToolCallTelemetry in src/core/metrics/tool-lifecycle.ts',
    writes: 'tool.called rows in metrics/events.jsonl — the per-tool verdict channel the tool-called backlog feed reads',
    sources: {
      verseSessions: {
        path: 'the Verse session event logs under ~/.ashlr/verse/sessions',
        role: 'paired tool-use/tool-result events the fold turns into tool.called candidates — legitimately absent on an install that has never run a Verse session',
        short: 'the Verse session logs',
        stateText: {
          unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
          'not-dir': 'reports \'not-dir\' — a non-directory sits at the sessions path',
        },
      },
    },
    signalText: {
      'pass-error': {
        kind: 'the tool-telemetry-sync pass reported state:\'error\' or \'telemetry-unreadable\' — the events journal read-back failed so dedup cannot run — or threw before reporting',
        title: 'Tool-call telemetry fold keeps failing',
      },
      'invalid-rows': {
        kind: 'recordEvent refused folded candidates — telemetry contract or secret-shape violations dropped tool.called evidence at the write boundary',
        title: 'Tool-call telemetry fold keeps dropping candidates at the write boundary',
      },
    },
  },
  {
    name: 'pr-rating-sync',
    label: 'PR-rating producer',
    sync: 'syncPrRating in src/core/metrics/pr-rating-sync.ts (rateMergedPrs in src/core/metrics/pr-rating.ts)',
    writes: 'sampled pr.rated rows in metrics/events.jsonl — the llm-judge rating channel scoring.quality()\'s rating blend reads',
    sources: {},
    signalText: {
      'pass-error': {
        kind: 'the pr-rating-sync pass reported state:\'error\' — the producer threw or its events-journal read-back failed (journal-unreadable, journaled as telemetry-unreadable: alreadyRated dedup cannot run so the pass refuses to rate rather than risk double rows) — or the pass threw before reporting',
        title: 'PR-rating producer keeps failing',
      },
      'producer-missing': {
        kind: 'the pr-rating producer module (metrics/pr-rating.ts) failed the lazy import inside syncPrRating — the module ships in this tree, so a miss is build, install or bundling damage, not an unshipped module',
        title: 'PR-rating producer module keeps failing to load',
      },
      'dropped-rows': {
        kind: 'the rater or the recordEvent writer dropped fetched ratings — gradeBatch rater errors or telemetry contract/secret-shape refusals at the write boundary',
        title: 'PR-rating producer keeps dropping ratings',
      },
      'fetch-failed': {
        kind: 'gh pr view fetches keep failing for sampled PRs — gh missing, unauthenticated, rate-limited or returning unparseable/title-less replies, so candidates are counted fetchFailed and never rated on guesses',
        title: 'PR-rating producer keeps failing to fetch PR views',
      },
    },
  },
];

const PRODUCER_BY_NAME: ReadonlyMap<MetricsProducerName, ProducerSpec> = new Map(
  PRODUCERS.map((spec) => [spec.name, spec]),
);

// ---------------------------------------------------------------------------
// Options + row contract — one pass row exactly as the journal writes it
// ---------------------------------------------------------------------------

export interface MetricsProducerItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding the improve-<job>.jsonl journals; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default METRICS_PRODUCER_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default METRICS_PRODUCER_BACKLOG_MAX_ITEMS, hard-capped). */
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

/** One projected pass row: the journal's {v:1, at, state, signals[], detail} flattened for the fold. */
export interface MetricsProducerPassRow {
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
function projectRow(value: unknown): MetricsProducerPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > METRICS_PRODUCER_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > METRICS_PRODUCER_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as MetricsProducerPassRow['state'],
    signals,
    detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null,
  };
}

// ---------------------------------------------------------------------------
// Fold — one pass over each journal's retained rows, per producer
// ---------------------------------------------------------------------------

interface SignalAccum {
  producer: MetricsProducerName;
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

export interface MetricsProducerFold {
  /** Per-(producer, signal) accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Per-producer newest-row verdicts: alive/dead and recovery evidence stay inside one journal. */
  newestClean: Map<MetricsProducerName, MetricsProducerPassRow>;
  /** The clock instant the fold ran against — signal recency is measured from it. */
  nowMs: number;
  /** Valid pass rows seen inside the window across all journals. */
  rows: number;
  /** Rows skipped for malformed shape or unparseable timestamp. */
  skippedRows: number;
  /** Rows outside the window — normal aging, counted for context only. */
  outOfWindow: number;
}

/**
 * Fold one producer journal's projected rows into the shared fold.
 * Rows that cannot be placed inside the window are counted, never
 * guessed. The newest signal-free row per producer decides whether
 * that producer's condition recovered — one producer's clean pass
 * never masks another's recurring failure.
 */
function foldProducerRows(
  fold: MetricsProducerFold,
  producer: MetricsProducerName,
  rows: readonly MetricsProducerPassRow[],
  windowStartMs: number,
  windowEndMs: number,
): void {
  for (const row of rows) {
    if (!Number.isFinite(row.atMs)) { fold.skippedRows++; continue; }
    if (row.atMs < windowStartMs || row.atMs > windowEndMs) { fold.outOfWindow++; continue; }
    fold.rows++;
    if (row.signals.length === 0) {
      const clean = fold.newestClean.get(producer);
      if (clean === undefined || row.atMs >= clean.atMs) fold.newestClean.set(producer, row);
    }
    const day = dayOf(row.atMs);
    const example = row.detail === null ? null
      : scrubSecrets(row.detail).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_EXAMPLE_CHARS);
    for (const signal of new Set(row.signals)) {
      const key = `${producer}${signal}`;
      let accum = fold.cells.get(key);
      if (accum === undefined) {
        accum = { producer, signal, rows: 0, days: new Set(), examples: [], firstMs: null, lastMs: null };
        fold.cells.set(key, accum);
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
}

/**
 * The cells a fold emits: (producer, signal) pairs at the recurring
 * bar whose signal was still seen inside the recency bound AND whose
 * evidence chain no clean pass from the SAME producer has superseded —
 * "keeps failing", not "failed repeatedly last week" and not
 * "recovered an hour ago".
 */
export function metricsProducerCells(fold: MetricsProducerFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - METRICS_PRODUCER_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < METRICS_PRODUCER_MIN_PASSES || accum.days.size < METRICS_PRODUCER_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean.get(accum.producer);
      return clean === undefined || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.producer.localeCompare(b.producer) || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-<job>.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), one journal per producer written by appendMetricsProducerPass / appendMetricsProducerPassError in src/core/improve/metrics-producer-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of the daemon\'s outcome-evidence producer syncs on the self-improvement cadence. reward-sync (src/core/metrics/reward-feed.ts) folds metrics/jobs.jsonl plus api-spend costs into $ASHLR_HOME/metrics/reward-signals.jsonl — the reward substrate router calibration, the eval harness and `phm router outcomes` read; pr-telemetry-sync (src/core/metrics/pr-lifecycle.ts), session-telemetry-sync (src/core/metrics/session-lifecycle.ts), outside-pr-telemetry-sync (src/core/metrics/outside-pr-lifecycle.ts), tool-telemetry-sync (src/core/metrics/tool-lifecycle.ts) and pr-rating-sync (src/core/metrics/pr-rating-sync.ts → pr-rating.ts) fold the jobs-ledger tail, the outside-PR outcomes journal, the Verse session event logs and unjudged pr.merged rows into pr.opened/pr.merged/pr.reverted, session.started/session.ended/usage, tool.called and sampled pr.rated rows in metrics/events.jsonl. Until the journal existed each pass\'s whole verdict — state, per-source read states, fold and write tallies — was dropped except for the tick ledger\'s ok/error bit.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the producer\'s newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the producer jobs launch only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet is genuinely idle (for a \'src-jobs-*\' signal verify metrics/jobs.jsonl really has no rows the fold could use — the syncs\' own reports are not CLI-visible, so count the ledger directly), the missing join ledgers simply have no evidence yet on this install (no api-spend or work-market rows recorded — a designed absence the writer does not signal), or repairing the cause needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

/** Split a src- signal into its source name and read state; null for pass-level keys or foreign shapes. */
function sourceSignalParts(spec: ProducerSpec, signal: string): { name: string; state: string } | null {
  if (!signal.startsWith('src-')) return null;
  const rest = signal.slice(4);
  // Source names are camelCase without dashes; the state suffix may contain dashes ('not-file').
  for (const name of Object.keys(spec.sources)) {
    const prefix = `${name}-`;
    if (!rest.startsWith(prefix)) continue;
    const state = rest.slice(prefix.length);
    return SOURCE_STATES.has(state) ? { name, state } : null;
  }
  return null;
}

function signalKindText(spec: ProducerSpec, signal: string): string {
  const parts = sourceSignalParts(spec, signal);
  if (parts !== null) {
    const source = spec.sources[parts.name];
    if (source !== undefined) {
      return `the ${spec.label} — ${source.path} (${source.role}) ${source.stateText[parts.state] ?? `reports '${parts.state}'`}, so that evidence never joined the fold`;
    }
  }
  const entry = spec.signalText[signal];
  return entry === undefined
    ? `the ${spec.label} pass — it keeps recording '${signal}'`
    : `the ${spec.label} pass — ${entry.kind}`;
}

function signalTitle(spec: ProducerSpec, signal: string): string {
  const parts = sourceSignalParts(spec, signal);
  if (parts !== null) {
    const source = spec.sources[parts.name];
    if (source !== undefined) {
      const stateWord = parts.state === 'missing' ? 'missing'
        : parts.state === 'unreadable' ? 'unreadable'
        : parts.state === 'too-large' ? 'over the read bound'
        : parts.state === 'not-read' ? 'unread'
        : 'not a regular file';
      return `${spec.label} keeps finding ${source.short} ${stateWord}`.slice(0, MAX_TITLE_CHARS);
    }
  }
  const entry = spec.signalText[signal];
  if (entry !== undefined) return entry.title.slice(0, MAX_TITLE_CHARS);
  return `${spec.label} keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: MetricsProducerFold, repo: string): string {
  const spec = PRODUCER_BY_NAME.get(accum.producer);
  const windowDays = Math.round(METRICS_PRODUCER_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled ${spec?.label ?? accum.producer} on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${METRICS_PRODUCER_SIGNAL_RECENT_HOURS} hours with no clean pass from the same producer since, so the outcome-evidence pipeline is degraded while the daemon looks healthy.`,
    '',
    `The ${accum.producer} off-tick job (${spec?.sync ?? 'the producer sync'}, launched from src/core/daemon/loop.ts on the self-improvement cadence) appends its pass rows to metrics/improve-${accum.producer}.jsonl under the runs dir and writes ${spec?.writes ?? 'the outcome metrics ledger'}. Until appendMetricsProducerPass journaled each pass the tick wrapper kept only the ok/error bit — every degraded verdict the sync computed was discarded — so a dark evidence pipeline, a dead telemetry-journal dedup read, write-boundary refusals or ledger conflicts all looked identical to a healthy pass over a quiet window. '${accum.signal}' is the writer's own classification of those results.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(spec ?? fallbackSpec(accum.producer), accum.signal)} keeps failing: for a 'src-*' signal reproduce the read — check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs for the daemon process vs this read), the ledger's directory (metrics/ for the jobs and spend ledgers, the runs root for the outside-PR outcomes journal, ~/.ashlr/verse/sessions for the Verse session logs), file ownership and mode (readLedgerTail refuses symlinks, non-regular files and unstable reads — a directory at the path reports 'not-file', a permission or custody failure 'unreadable', an over-bound file 'too-large'), and whether the producing daemon job is actually running; for 'src-jobs-missing' on the three jobs-ledger producers verify metrics/jobs.jsonl exists and has in-window rows — a fleet that has never recorded an outcome is dark evidence, not a quiet one; for 'src-spend-*'/'src-market-*' check whether api-spend or work-market rows were ever recorded on this install (a designed absence the writer does not signal — if the journal shows the signal anyway the state mapping drifted); for 'pass-error' find which call threw or which read reported 'error'/'telemetry-unreadable' inside the sync — 'telemetry-unreadable' means the events journal's own read-back failed so first-write-wins dedup cannot run and the channel refuses to write rather than risk double rows; for 'invalid-rows' inspect the refused candidates' shapes against recordEvent's validInput contract (secret-shaped strings are the usual cause — the scrubber should have caught them upstream); for 'conflicts-rows' compare the same jobId's outcome rows across metrics/jobs.jsonl passes; for 'ignored-rows' diff the outside-PR outcomes journal's row dialect against the fold's contract; for 'producer-missing' (pr-rating-sync only) check the lazy import of metrics/pr-rating.js inside syncPrRating — the module ships, so a miss means the installed build is damaged; for 'dropped-rows'/'fetch-failed' read the pass row's detail tallies — fetchFailed counts gh misses (gh auth, rate limit or unparseable replies) and dropped counts rater errors plus recordEvent refusals, so a persistently broken gh or rater starves the pr.rated channel while every pass still reports ok. A designed absence — a missing join ledger with no evidence yet, a missing outside-PR journal on an install that never synced one, deduped 'skipped' tallies, self-improvement off — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the producer's newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

/** Minimal spec for a producer name missing from the registry — foreign rows stay honest, never guessed. */
function fallbackSpec(name: MetricsProducerName): ProducerSpec {
  return {
    name,
    label: name,
    sync: 'the producer sync in src/core/metrics/',
    writes: 'the outcome metrics ledger',
    sources: {},
    signalText: {},
  };
}

function degradedItem(spec: ProducerSpec | undefined, state: string, repo: string): CloudBacklogItem {
  const producer = spec?.name ?? 'unknown';
  const id = `metrics-producer-degraded-${sha(`metrics-producer-degraded:${producer}:${state}`)}`;
  return {
    id,
    title: `${spec?.label ?? producer} pass journal cannot be read`.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's ${spec?.label ?? producer} pass journal at metrics/improve-${producer}.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled producer fold writes can no longer be folded, so a degraded or dead outcome-evidence lane would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendMetricsProducerPass functions in src/core/improve/metrics-producer-pass-journal.ts inside the daemon\'s producer off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no ${producer} pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: producer,
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: MetricsProducerFold, repo: string): CloudBacklogItem {
  const spec = PRODUCER_BY_NAME.get(accum.producer);
  return {
    id: `metrics-producer-${sha(`metrics-producer:${accum.producer}:${accum.signal}`)}`,
    title: signalTitle(spec ?? fallbackSpec(accum.producer), accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: accum.producer,
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals across the metrics-
 * producer pass journals. Total: a missing journal yields no items (no
 * pass has been recorded — a clean empty source), an unreadable or
 * non-file journal yields that producer's degraded-source item alone,
 * and any read or fold failure yields no items rather than throwing
 * into discovery. There is deliberately no stall item: the passes
 * launch only while self-improvement is armed on the off-tick cadence,
 * so silence is a designed absence this fold cannot distinguish from
 * a dead daemon.
 */
export async function metricsProducerPassBacklogItems(opts: MetricsProducerItemsOptions): Promise<CloudBacklogItem[]> {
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
      : METRICS_PRODUCER_WINDOW_HOURS * 3_600_000;
    const windowStartMs = nowMs - windowMs;
    const windowEndMs = nowMs + METRICS_PRODUCER_FUTURE_SKEW_MS;
    const fold: MetricsProducerFold = { cells: new Map(), newestClean: new Map(), nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
    const degraded: CloudBacklogItem[] = [];
    for (const name of METRICS_PRODUCER_NAMES) {
      const journalPath = join(runsDir, metricsProducerPassJournalRelative(name));
      const tail = await readLedgerTail(journalPath, METRICS_PRODUCER_TAIL_BYTES);
      if (tail.state === 'missing') continue;
      const spec = PRODUCER_BY_NAME.get(name);
      if (tail.state !== 'read') { degraded.push(degradedItem(spec, tail.state, repo)); continue; }
      const rows: MetricsProducerPassRow[] = [];
      for (const line of tail.text.split('\n')) {
        if (line.trim() === '') continue;
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { fold.skippedRows++; continue; }
        const row = projectRow(parsed);
        if (row === null) { fold.skippedRows++; continue; }
        rows.push(row);
      }
      foldProducerRows(fold, name, rows, windowStartMs, windowEndMs);
    }
    const cells = metricsProducerCells(fold);
    const limit = Math.max(1, Math.min(opts.limit ?? METRICS_PRODUCER_BACKLOG_MAX_ITEMS, METRICS_PRODUCER_ITEM_HARD_MAX));
    const items = cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
    return [...degraded, ...items].slice(0, METRICS_PRODUCER_ITEM_HARD_MAX);
  } catch {
    return [];
  }
}
