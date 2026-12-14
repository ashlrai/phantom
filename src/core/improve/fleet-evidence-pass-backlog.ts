/**
 * Fleet-evidence pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. Two daemon off-tick jobs on the self-improvement
 * cadence (every twentieth maintenance tick while selfImprove is
 * armed, launched together in src/core/daemon/loop.ts) fold the same
 * jobs-ledger tail's current-attempt finishes plus worker-log and
 * .base.meta evidence into the fleet evidence ledgers every
 * empty-job and routing consumer reads: `empty-tag-sync`
 * (src/core/fleet/empty-tag-sync.ts) writes job.empty-tag.v1 rows into
 * metrics/empty-tags.jsonl plus the dupcheck outcome rows — the
 * per-job WHY tags `phm jobs empty`, the dupcheck gate, learn-propose's
 * failure clusters and the router outcome fold join; `model-cap-sync`
 * (src/core/fleet/model-cap-sync.ts) refreshes metrics/model-caps.json —
 * the per-model usage-cap marks `phm pools` lists as cappedModels and
 * pickModel falls back on. Each sync's whole verdict — state, the
 * jobs-ledger and secondary-ledger read states, fold and write
 * tallies — was dropped by the tick wrapper except for the ok/error
 * bit, and BOTH syncs gate their entire pass on a secondary ledger:
 * an unreadable or non-file empty-tags.jsonl stops all tag and
 * dupcheck-outcome recording while the result's state stays 'read'
 * and the phase records ok, and an unreadable model-caps.json stops
 * all cap refresh for the same reason — a blind read-modify-write
 * could drop live marks. appendFleetEvidencePass now writes one
 * bounded {v:1, at, state, signals[], detail} row per completed pass
 * to <runsDir>/metrics/improve-<job>.jsonl — one journal per sync so
 * each keeps its own heartbeat — plus 'pass-error' rows for passes
 * that reported or threw a failure. fleetEvidencePassBacklogItems
 * folds those journals into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Each journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the writer
 *    creates it lazily on the first pass; an unreadable or non-file
 *    one yields that sync's degraded-source item alone rather than
 *    folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    (sync, signal) cell emits only at FLEET_EVIDENCE_MIN_PASSES
 *    adverse rows inside the window AND FLEET_EVIDENCE_MIN_DAYS
 *    distinct UTC days, only while the signal's last sighting sits
 *    inside the FLEET_EVIDENCE_SIGNAL_RECENT_HOURS recency bound,
 *    and only while no signal-free pass has landed after that sighting
 *    in the SAME sync's journal — a condition that sync has since
 *    recovered from never queues a session, and one sync's clean pass
 *    never masks the other's recurring failure.
 *  - NO STALL ITEM, deliberately: the passes launch only while
 *    selfImprove is armed, off-tick maintenance is enabled and the
 *    tick count lands on the cadence — three designed silences this
 *    fold cannot see (the self-improvement flag lives in fleet config
 *    the backlog does not read, and a stopped daemon journals nothing
 *    anywhere). Silence is a designed absence here, the same call
 *    learn-propose-pass-backlog and metrics-producer-pass-backlog
 *    make; the degraded journal and recurring-signal cells are the
 *    whole feed.
 *  - Fleet machinery only: the journals describe this install's runs
 *    dir and Ashlr home ledgers, which maintain this repository's
 *    evidence capture — items emit only when the backlog target's
 *    repository name is 'phantom', the same last-segment rule the
 *    sibling feeds apply. Dedup is downstream: the item id hashes the
 *    sync and signal key, never the counts or timestamps, so a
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
  FLEET_EVIDENCE_PASS_MAX_DETAIL_CHARS,
  FLEET_EVIDENCE_PASS_MAX_SIGNALS,
  FLEET_EVIDENCE_SYNC_NAMES,
  fleetEvidencePassJournalRelative,
  type FleetEvidenceSyncName,
} from './fleet-evidence-pass-journal.js';

/** Items one call may emit; the (sync × signal) space is bounded by the writer's vocabulary. */
export const FLEET_EVIDENCE_BACKLOG_MAX_ITEMS = 12;
const FLEET_EVIDENCE_ITEM_HARD_MAX = 30;
/** A cell emits only at this many adverse rows inside the window... */
export const FLEET_EVIDENCE_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const FLEET_EVIDENCE_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const FLEET_EVIDENCE_WINDOW_HOURS = 168;
/**
 * A cell's last adverse row must sit inside this recency bound to emit
 * — "still occurring recently", not merely recurring somewhere in the
 * window. The passes run every twentieth self-improvement tick, so a
 * day of silence already means many missed cadences or a recovered
 * condition.
 */
export const FLEET_EVIDENCE_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read per journal; one row per cadence pass keeps months inside this. */
const FLEET_EVIDENCE_TAIL_BYTES = 512 * 1024;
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
const FLEET_EVIDENCE_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);
/** Every adverse source state the writer can emit, plus the designed ones it never signals but may record in detail. */
const SOURCE_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file', 'not-dir', 'too-large', 'not-read']);

// ---------------------------------------------------------------------------
// Sync registry — one entry per journaled pass, carrying the human
// labels the prompts and titles need. Signal keys stay sync-relative
// inside each journal; cells below are keyed (sync, signal).
// ---------------------------------------------------------------------------

interface SyncSourceLabel {
  /** Evidence path the source reads, for prompts. */
  path: string;
  /** What the source carries, for prompts. */
  role: string;
  /** Short name for titles. */
  short: string;
  /** Per-state explanation for src-<name>-<state> prompts. */
  stateText: Record<string, string>;
}

interface SyncSpec {
  /** Daemon job name — the improve-<name>.jsonl journal suffix and cell identity. */
  name: FleetEvidenceSyncName;
  /** Human name for titles/prompts. */
  label: string;
  /** Sync function + module, for reproduction guidance. */
  sync: string;
  /** Ledger the pass writes, for prompts. */
  writes: string;
  /** Evidence sources the pass reads, keyed by the src- signal's <name>. */
  sources: Record<string, SyncSourceLabel>;
  /** Human text for the pass-level signals this sync can emit. */
  signalText: Record<string, { kind: string; title: string }>;
}

const SYNCS: readonly SyncSpec[] = [
  {
    name: 'empty-tag-sync',
    label: 'empty-job tag fold',
    sync: 'syncEmptyTagsFromJobsLedger in src/core/fleet/empty-tag-sync.ts',
    writes: 'job.empty-tag.v1 rows in metrics/empty-tags.jsonl plus the dupcheck outcome rows in metrics/dupcheck.jsonl — the per-job WHY tags `phm jobs empty`, the dupcheck gate, learn-propose\'s failure clusters and the router outcome fold join',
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
      tags: {
        path: 'metrics/empty-tags.jsonl under the runs dir',
        role: 'the recorded-tag seen-set the fold dedups against — an unreadable or non-file ledger skips ALL recording rather than risk duplicate evidence rows, so empty-job tags and dupcheck outcomes stop flowing while the pass reports ok',
        short: 'the empty-tags ledger',
        stateText: {
          unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
          'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
          'too-large': 'reports \'too-large\' — the ledger exceeds the bounded tail read',
        },
      },
    },
    signalText: {
      'pass-error': {
        kind: 'the empty-tag-sync pass reported state:\'error\' — a recordEmptyTags/recordDupcheckOutcomes write failure or an unexpected exception inside the job — or threw before reporting',
        title: 'Empty-job tag fold keeps failing',
      },
    },
  },
  {
    name: 'model-cap-sync',
    label: 'model usage-cap fold',
    sync: 'syncModelCapsFromJobsLedger in src/core/fleet/model-cap-sync.ts',
    writes: 'metrics/model-caps.json — the per-model usage-cap marks `phm pools` lists as cappedModels and pickModel falls back on when a model hits its own limit',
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
      caps: {
        path: 'metrics/model-caps.json under the runs dir',
        role: 'the cap-mark document the fold read-modify-writes — an unreadable document skips the whole pass because a blind rewrite could drop live marks, so usage caps stop refreshing while the pass reports ok (cap enforcement fails open)',
        short: 'the model-caps ledger',
        stateText: {
          unreadable: 'reports \'unreadable\' — unparseable JSON, a non-object document, a non-array caps section or a read error (readModelCaps returns null for every failure but ENOENT)',
          'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
          'too-large': 'reports \'too-large\' — the ledger exceeds the bounded read',
        },
      },
    },
    signalText: {
      'pass-error': {
        kind: 'the model-cap-sync pass reported state:\'error\' — a writeModelCaps failure or an unexpected exception inside the job — or threw before reporting',
        title: 'Model usage-cap fold keeps failing',
      },
    },
  },
];

const SYNC_BY_NAME: ReadonlyMap<FleetEvidenceSyncName, SyncSpec> = new Map(
  SYNCS.map((spec) => [spec.name, spec]),
);

// ---------------------------------------------------------------------------
// Options + row contract — one pass row exactly as the journal writes it
// ---------------------------------------------------------------------------

export interface FleetEvidenceItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding the improve-<job>.jsonl journals; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default FLEET_EVIDENCE_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default FLEET_EVIDENCE_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface FleetEvidencePassRow {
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
function projectRow(value: unknown): FleetEvidencePassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > FLEET_EVIDENCE_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > FLEET_EVIDENCE_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as FleetEvidencePassRow['state'],
    signals,
    detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null,
  };
}

// ---------------------------------------------------------------------------
// Fold — one pass over each journal's retained rows, per sync
// ---------------------------------------------------------------------------

interface SignalAccum {
  sync: FleetEvidenceSyncName;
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

export interface FleetEvidenceFold {
  /** Per-(sync, signal) accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Per-sync newest-row verdicts: alive/dead and recovery evidence stay inside one journal. */
  newestClean: Map<FleetEvidenceSyncName, FleetEvidencePassRow>;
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
 * Fold one sync journal's projected rows into the shared fold.
 * Rows that cannot be placed inside the window are counted, never
 * guessed. The newest signal-free row per sync decides whether
 * that sync's condition recovered — one sync's clean pass
 * never masks the other's recurring failure.
 */
function foldSyncRows(
  fold: FleetEvidenceFold,
  sync: FleetEvidenceSyncName,
  rows: readonly FleetEvidencePassRow[],
  windowStartMs: number,
  windowEndMs: number,
): void {
  for (const row of rows) {
    if (!Number.isFinite(row.atMs)) { fold.skippedRows++; continue; }
    if (row.atMs < windowStartMs || row.atMs > windowEndMs) { fold.outOfWindow++; continue; }
    fold.rows++;
    if (row.signals.length === 0) {
      const clean = fold.newestClean.get(sync);
      if (clean === undefined || row.atMs >= clean.atMs) fold.newestClean.set(sync, row);
    }
    const day = dayOf(row.atMs);
    const example = row.detail === null ? null
      : scrubSecrets(row.detail).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_EXAMPLE_CHARS);
    for (const signal of new Set(row.signals)) {
      const key = `${sync}${signal}`;
      let accum = fold.cells.get(key);
      if (accum === undefined) {
        accum = { sync, signal, rows: 0, days: new Set(), examples: [], firstMs: null, lastMs: null };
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
 * The cells a fold emits: (sync, signal) pairs at the recurring
 * bar whose signal was still seen inside the recency bound AND whose
 * evidence chain no clean pass from the SAME sync has superseded —
 * "keeps failing", not "failed repeatedly last week" and not
 * "recovered an hour ago".
 */
export function fleetEvidenceCells(fold: FleetEvidenceFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - FLEET_EVIDENCE_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < FLEET_EVIDENCE_MIN_PASSES || accum.days.size < FLEET_EVIDENCE_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean.get(accum.sync);
      return clean === undefined || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.sync.localeCompare(b.sync) || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-<job>.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), one journal per sync written by appendEmptyTagSyncPass / appendModelCapSyncPass / appendFleetEvidencePassError in src/core/improve/fleet-evidence-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of the daemon\'s jobs-ledger finish-evidence syncs on the self-improvement cadence. empty-tag-sync (src/core/fleet/empty-tag-sync.ts) folds the jobs.jsonl tail\'s current-attempt empty finishes plus their log tails into job.empty-tag.v1 rows in metrics/empty-tags.jsonl and the matching dupcheck outcome rows; model-cap-sync (src/core/fleet/model-cap-sync.ts) folds the same tail\'s finishes plus worker-log and .base.meta evidence into the per-model usage-cap marks of metrics/model-caps.json that `phm pools` lists and pickModel honors. Until the journal existed each pass\'s whole verdict — state, the jobs-ledger and secondary-ledger read states, fold and write tallies — was dropped except for the tick ledger\'s ok/error bit.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the sync\'s newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the sync jobs launch only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet is genuinely idle (for a \'src-jobs-*\' signal verify metrics/jobs.jsonl really has no rows the fold could use — the syncs\' own reports are not CLI-visible, so count the ledger directly; for the secondary ledgers a \'missing\' state is a designed first-run absence the writer never signals), the per-pass classify/read caps are simply draining a backlog (the \'deferred\' tally is bounded loss by design — it shrinks pass over pass, it does not accumulate), or repairing the cause needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

/** Split a src- signal into its source name and read state; null for pass-level keys or foreign shapes. */
function sourceSignalParts(spec: SyncSpec, signal: string): { name: string; state: string } | null {
  if (!signal.startsWith('src-')) return null;
  const rest = signal.slice(4);
  // Source names carry no dashes; the state suffix may contain dashes ('not-file').
  for (const name of Object.keys(spec.sources)) {
    const prefix = `${name}-`;
    if (!rest.startsWith(prefix)) continue;
    const state = rest.slice(prefix.length);
    return SOURCE_STATES.has(state) ? { name, state } : null;
  }
  return null;
}

function signalKindText(spec: SyncSpec, signal: string): string {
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

function signalTitle(spec: SyncSpec, signal: string): string {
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

function signalPrompt(accum: SignalAccum, fold: FleetEvidenceFold, repo: string): string {
  const spec = SYNC_BY_NAME.get(accum.sync);
  const windowDays = Math.round(FLEET_EVIDENCE_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled ${spec?.label ?? accum.sync} on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${FLEET_EVIDENCE_SIGNAL_RECENT_HOURS} hours with no clean pass from the same sync since, so the fleet's finish-evidence capture is degraded while the daemon looks healthy.`,
    '',
    `The ${accum.sync} off-tick job (${spec?.sync ?? 'the evidence sync'}, launched from src/core/daemon/loop.ts on the self-improvement cadence) appends its pass rows to metrics/improve-${accum.sync}.jsonl under the runs dir and writes ${spec?.writes ?? 'the fleet evidence ledger'}. Until appendFleetEvidencePass journaled each pass the tick wrapper kept only the ok/error bit — every degraded verdict the sync computed was discarded — so a dark jobs ledger, a gated secondary ledger, or a write failure all looked identical to a healthy pass over a quiet window. '${accum.signal}' is the writer's own classification of those results.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(spec ?? fallbackSpec(accum.sync), accum.signal)} keeps failing: for a 'src-*' signal reproduce the read — check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs for the daemon process vs this read), the ledger's directory (metrics/ for both), file ownership and mode (readLedgerTail refuses symlinks, non-regular files and unstable reads — a directory at the path reports 'not-file', a permission or custody failure 'unreadable', an over-bound file 'too-large'), and whether the producing daemon job is actually running; for 'src-jobs-*' on either sync verify metrics/jobs.jsonl exists and has in-window finish rows the currentAttemptFinishes fold can use — a fleet that has never recorded an outcome is dark evidence, not a quiet one; for 'src-tags-*' check metrics/empty-tags.jsonl specifically — the sync skips ALL recording while it cannot be read (duplicate rows are worse than none), so confirm whether 'phm jobs empty --record' or a foreign process damaged it, and whether empty-tag-backlog's untagged-majority cell is also going quiet for the same reason; for 'src-caps-*' check metrics/model-caps.json — readModelCaps returns null for every failure but ENOENT, so 'unreadable' means unparseable JSON, a non-object document, a non-array caps section or a read error, and model-caps-backlog's off-contract cell should name the same damage from the document side; for 'pass-error' find which call threw inside the sync — the bounded error text rides the row's detail (recordEmptyTags/recordDupcheckOutcomes for empty-tag-sync, writeModelCaps or the fold for model-cap-sync). A designed absence — a missing secondary ledger with no evidence yet, self-improvement off, deferred tallies still draining — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

/** Minimal spec for a sync name missing from the registry — foreign rows stay honest, never guessed. */
function fallbackSpec(name: FleetEvidenceSyncName): SyncSpec {
  return {
    name,
    label: name,
    sync: 'the evidence sync in src/core/fleet/',
    writes: 'the fleet evidence ledger',
    sources: {},
    signalText: {},
  };
}

function degradedItem(spec: SyncSpec | undefined, state: string, repo: string): CloudBacklogItem {
  const sync = spec?.name ?? 'unknown';
  const id = `fleet-evidence-degraded-${sha(`fleet-evidence-degraded:${sync}:${state}`)}`;
  return {
    id,
    title: `${spec?.label ?? sync} pass journal cannot be read`.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's ${spec?.label ?? sync} pass journal at metrics/improve-${sync}.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled evidence fold writes can no longer be folded, so a degraded or dead capture lane would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendEmptyTagSyncPass / appendModelCapSyncPass / appendFleetEvidencePassError functions in src/core/improve/fleet-evidence-pass-journal.ts inside the daemon\'s evidence-sync off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no ${sync} pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: sync,
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: FleetEvidenceFold, repo: string): CloudBacklogItem {
  const spec = SYNC_BY_NAME.get(accum.sync);
  return {
    id: `fleet-evidence-${sha(`fleet-evidence:${accum.sync}:${accum.signal}`)}`,
    title: signalTitle(spec ?? fallbackSpec(accum.sync), accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: accum.sync,
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals across the fleet-
 * evidence pass journals. Total: a missing journal yields no items (no
 * pass has been recorded — a clean empty source), an unreadable or
 * non-file journal yields that sync's degraded-source item alone,
 * and any read or fold failure yields no items rather than throwing
 * into discovery. There is deliberately no stall item: the passes
 * launch only while self-improvement is armed on the off-tick cadence,
 * so silence is a designed absence this fold cannot distinguish from
 * a dead daemon.
 */
export async function fleetEvidencePassBacklogItems(opts: FleetEvidenceItemsOptions): Promise<CloudBacklogItem[]> {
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
      : FLEET_EVIDENCE_WINDOW_HOURS * 3_600_000;
    const windowStartMs = nowMs - windowMs;
    const windowEndMs = nowMs + FLEET_EVIDENCE_FUTURE_SKEW_MS;
    const fold: FleetEvidenceFold = { cells: new Map(), newestClean: new Map(), nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
    const degraded: CloudBacklogItem[] = [];
    for (const name of FLEET_EVIDENCE_SYNC_NAMES) {
      const journalPath = join(runsDir, fleetEvidencePassJournalRelative(name));
      const tail = await readLedgerTail(journalPath, FLEET_EVIDENCE_TAIL_BYTES);
      if (tail.state === 'missing') continue;
      const spec = SYNC_BY_NAME.get(name);
      if (tail.state !== 'read') { degraded.push(degradedItem(spec, tail.state, repo)); continue; }
      const rows: FleetEvidencePassRow[] = [];
      for (const line of tail.text.split('\n')) {
        if (line.trim() === '') continue;
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { fold.skippedRows++; continue; }
        const row = projectRow(parsed);
        if (row === null) { fold.skippedRows++; continue; }
        rows.push(row);
      }
      foldSyncRows(fold, name, rows, windowStartMs, windowEndMs);
    }
    const cells = fleetEvidenceCells(fold);
    const limit = Math.max(1, Math.min(opts.limit ?? FLEET_EVIDENCE_BACKLOG_MAX_ITEMS, FLEET_EVIDENCE_ITEM_HARD_MAX));
    const items = cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
    return [...degraded, ...items].slice(0, FLEET_EVIDENCE_ITEM_HARD_MAX);
  } catch {
    return [];
  }
}
