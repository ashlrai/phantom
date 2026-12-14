/**
 * Test-supply probe pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. runTestSupplyProbe
 * (src/core/driver/test-supply-probe.ts) is the daemon's
 * `test-supply-probe` off-tick job on the self-improvement cadence
 * (every twentieth maintenance tick while selfImprove is armed, run in
 * a child process because the checkout scan is a synchronous multi-second
 * parse): it scans the fleet checkout through the same
 * inventoryTestCases `phm fleet test-supply --emit-*` uses, reads
 * router-queue.md through the gate's own 1 MiB contract and folds both
 * through the pure planTestSupply — the scheduled consumer
 * docs/TEST-SUPPLY.md named as missing, dry-run by default and persisting
 * the minted lines only while foundry.testSupplyApply arms the apply
 * half. The job self-throttles to one
 * scan per day against the pass journal's own rows and journals every
 * cadence pass — 'fresh' heartbeats included — through
 * test-supply-probe-pass-journal.ts. Until the journal existed the
 * probe's whole result was dropped except for the tick ledger's
 * ok/skipped/degraded verdict, and a probe that threw left only the
 * tick ledger's error bit: a dead scan, a queue file that stopped
 * reading, or an inventory that kept hitting its bounds looked
 * identical to a healthy pass.
 * testSupplyProbePassBacklogItems folds that journal into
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
 *    `at`, a known state, a boolean scanned flag, a signals array of
 *    bounded non-empty strings, bounded detail, and a supply block
 *    that re-validates through projectTestSupplyProbeSupply when
 *    present. Malformed lines are counted, never guessed; rows outside
 *    the window contribute nothing to signal cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at TEST_SUPPLY_PROBE_MIN_PASSES adverse
 *    rows inside the window AND TEST_SUPPLY_PROBE_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    TEST_SUPPLY_PROBE_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the pass has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed on the off-tick cadence — designed silences
 *    this fold cannot see (the flag lives in fleet config the backlog
 *    does not read, and a stopped daemon journals nothing anywhere).
 *    Silence is a designed absence here, the same call the sibling
 *    pass feeds make; the degraded journal and recurring-signal cells
 *    are the whole feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and its phantom checkout — items emit only when the backlog
 *    target's repository name is 'phantom', the same last-segment rule
 *    the sibling feeds apply. Dedup is downstream: the item id hashes
 *    the signal key, never the counts or timestamps, so a refresh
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
  projectTestSupplyProbeSupply,
  TEST_SUPPLY_PROBE_PASS_MAX_DETAIL_CHARS,
  TEST_SUPPLY_PROBE_PASS_MAX_SIGNALS,
  TEST_SUPPLY_PROBE_PASS_TAIL_BYTES,
  testSupplyProbePassJournalPath,
} from './test-supply-probe-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const TEST_SUPPLY_PROBE_BACKLOG_MAX_ITEMS = 8;
const TEST_SUPPLY_PROBE_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const TEST_SUPPLY_PROBE_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const TEST_SUPPLY_PROBE_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const TEST_SUPPLY_PROBE_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick
 * with a daily scan throttle, so a day of silence already means many
 * missed cadences or a recovered condition.
 */
export const TEST_SUPPLY_PROBE_SIGNAL_RECENT_HOURS = 24;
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
const TEST_SUPPLY_PROBE_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** The queue read states the writer's src-queue-<state> signals name. */
const QUEUE_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file', 'too-large']);

/** The candidates-journal read states the writer's src-candidates-<state> signals name. */
const CANDIDATES_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string; detail?: string }> = {
  'pass-error': {
    label: 'the pass reported state:\'error\' or threw before reporting — an unexpected failure inside the probe (the child spawn, the child result parse, the checkout scan or the queue read)',
    title: 'Test-supply probe keeps failing before reporting',
  },
  'scan-truncated': {
    label: 'the checkout inventory hit its file-count or total-bytes budget — the plan ran on partial coverage, so every supply tally is a lower bound rather than the checkout\'s full measurement',
    title: 'Test-supply probe keeps scanning a truncated checkout',
  },
  'apply-busy': {
    label: 'an apply-armed pass found the shared research-digest queue lock held by another writer — the minted lines were not persisted and the pass retries on the next scan',
    title: 'Test-supply probe keeps finding the queue lock busy',
    detail: 'foundry.testSupplyApply is armed but router-queue.md\'s research-digest lock stays held across passes — another writer (research-digest --apply, research-restock, fleet test-supply --apply or a sibling seam) is owning the queue; if the holder is wedged, clear the stale <queue>.research-digest.lock only after confirming no live writer',
  },
  'apply-failed': {
    label: 'an apply-armed pass threw while persisting the minted RQ-TESTSUPPLY- lines — the queue vanished or became unwritable mid-pass, or the plan/write errored',
    title: 'Test-supply probe keeps failing to apply the supply plan',
    detail: 'foundry.testSupplyApply is armed and the plan mints batches, but restockTestQueue under researchQueueRewriteTransaction keeps throwing — check router-queue.md still exists and is writable, the runs dir is intact, and reproduce with `phm fleet test-supply --candidates <json> --existing <json> --apply` against the same queue',
  },
};

/** Per-queue-state descriptions for src-queue-<state> signals. */
const QUEUE_STATE_TEXT: Record<string, { label: string; title: string; detail: string }> = {
  missing: {
    label: 'the queue read reported \'missing\' — no router-queue.md exists at the resolved path, so the plan never ran',
    title: 'Test-supply probe keeps finding no queue file',
    detail: 'router-queue.md under the runs dir\'s queue/ is absent — on an install with self-improvement armed the fleet queue should exist; verify $ASHLR_RUNS_DIR resolves for the daemon process and that queue writers still run',
  },
  unreadable: {
    label: 'the queue read reported \'unreadable\' — a permission, custody, torn-environment or mid-read failure',
    title: 'Test-supply probe keeps failing to read the queue',
    detail: 'router-queue.md exists but the bounded no-follow read fails — check file permissions, custody drift and whether the file is being replaced mid-read',
  },
  'not-file': {
    label: 'the queue read reported \'not-file\' — a directory or other non-file sits at the queue path',
    title: 'Test-supply probe finds a non-file at the queue path',
    detail: 'router-queue.md\'s path holds something that is not a regular file — inspect <runs>/queue/ for a misplaced directory or symlink target',
  },
  'too-large': {
    label: 'the queue read reported \'too-large\' — router-queue.md exceeds the gate\'s own 1 MiB bound, so even `phm fleet test-supply` could not plan against it',
    title: 'Test-supply probe finds an oversized queue file',
    detail: 'router-queue.md is past the 1 MiB bound the gate enforces — the queue needs rotation or the rows need archiving before any supply plan can read it',
  },
};

/** Per-state descriptions for src-candidates-<state> signals — the agent-derived journal's read verdicts. */
const CANDIDATES_STATE_TEXT: Record<string, { label: string; title: string; detail: string }> = {
  unreadable: {
    label: 'the candidates journal read reported \'unreadable\' — a permission, custody or mid-read failure on metrics/test-supply-candidates.jsonl',
    title: 'Test-supply probe keeps failing to read the candidates journal',
    detail: 'metrics/test-supply-candidates.jsonl exists but the bounded no-follow read fails — check file permissions and custody; every plan tally is then todo-only supply, a lower bound on the real candidate pool',
  },
  'not-file': {
    label: 'the candidates journal read reported \'not-file\' — a directory or other non-file sits at metrics/test-supply-candidates.jsonl',
    title: 'Test-supply probe finds a non-file at the candidates journal path',
    detail: 'metrics/test-supply-candidates.jsonl\'s path holds something that is not a regular file — inspect <runs>/metrics/ for a misplaced directory or symlink target',
  },
  'too-large': {
    label: 'the candidates journal read reported \'too-large\' — metrics/test-supply-candidates.jsonl exceeds the 1 MiB bound, so agent-derived rows past the cap are invisible to the plan',
    title: 'Test-supply probe finds an oversized candidates journal',
    detail: 'metrics/test-supply-candidates.jsonl is past the 1 MiB bound — the journal is append-only evidence, so it needs rotation: archive old rows (cases that already exist drop \'already-known\' anyway) or move stale evidence out of the live file',
  },
};

export interface TestSupplyProbePassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-test-supply-probe.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-test-supply-probe.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default TEST_SUPPLY_PROBE_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default TEST_SUPPLY_PROBE_BACKLOG_MAX_ITEMS, hard-capped). */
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

/** One projected pass row: the journal's {v:1, at, state, scanned, signals[], detail, supply?} flattened for the fold. */
export interface TestSupplyProbePassRow {
  atMs: number;
  state: 'ok' | 'degraded' | 'error';
  scanned: boolean;
  signals: string[];
  /** The pass's own compact tally line, when the writer recorded one. */
  detail: string | null;
}

/**
 * Structural validation of one persisted pass row against the writer's
 * contract: v:1, a parseable `at`, a known state, a boolean scanned
 * flag, a signals array of bounded non-empty strings, optional bounded
 * detail, and a supply block that re-validates when present (its
 * contents are tallies the fold never reads — presence is what matters).
 * Returns null for a corrupted or foreign row so the caller counts it
 * skipped rather than let damaged evidence masquerade as a real pass.
 * The fold re-checks the same shape because injected readers are not
 * trusted.
 */
function projectRow(value: unknown): TestSupplyProbePassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  if (typeof row['scanned'] !== 'boolean') return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > TEST_SUPPLY_PROBE_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > TEST_SUPPLY_PROBE_PASS_MAX_DETAIL_CHARS)) return null;
  if (row['supply'] !== undefined && projectTestSupplyProbeSupply(row['supply']) === null) return null;
  return {
    atMs,
    state: state as TestSupplyProbePassRow['state'],
    scanned: row['scanned'],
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

export interface TestSupplyProbePassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: TestSupplyProbePassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: TestSupplyProbePassRow | null;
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
export function foldTestSupplyProbePasses(
  rows: readonly TestSupplyProbePassRow[],
  nowMs: number,
  windowMs: number,
): TestSupplyProbePassFold {
  const fold: TestSupplyProbePassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + TEST_SUPPLY_PROBE_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: TestSupplyProbePassRow | null = null;
  let newestClean: TestSupplyProbePassRow | null = null;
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
export function testSupplyProbePassCells(fold: TestSupplyProbePassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - TEST_SUPPLY_PROBE_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < TEST_SUPPLY_PROBE_MIN_PASSES || accum.days.size < TEST_SUPPLY_PROBE_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-test-supply-probe.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendTestSupplyProbePass / appendTestSupplyProbePassError in src/core/improve/test-supply-probe-pass-journal.ts — one {v:1, at, state, scanned, signals[], detail, supply?} row per cadence pass of the daemon\'s test-supply-probe off-tick job, which runs runTestSupplyProbe (src/core/driver/test-supply-probe.ts) in a child process on the self-improvement cadence: the same inventoryTestCases scan `phm fleet test-supply --emit-existing/--emit-candidates` performs, the same bounded queue read the gate\'s dry-run uses, and the same pure planTestSupply — the scheduled consumer docs/TEST-SUPPLY.md named as missing, journaling what the reviewed gate WOULD mint. The pass stays a pure dry-run unless foundry.testSupplyApply arms it, in which case the same pass also persists the minted lines through restockTestQueue under the shared queue lock and the outcome rides supply.applyState/applied.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the test-supply-probe job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet checkout legitimately moved or was renamed (a \'missing\' result is a designed absence that never signals), the queue file was deliberately rotated or archived (a one-off \'too-large\' or \'missing\' resolves itself), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

/** Split a src- signal into its queue state; null for pass-level keys or foreign shapes. */
function queueSignalState(signal: string): string | null {
  if (!signal.startsWith('src-queue-')) return null;
  const state = signal.slice('src-queue-'.length);
  return QUEUE_STATES.has(state) ? state : null;
}

/** Split a src-candidates- signal into its journal state; null for other keys or foreign shapes. */
function candidatesSignalState(signal: string): string | null {
  if (!signal.startsWith('src-candidates-')) return null;
  const state = signal.slice('src-candidates-'.length);
  return CANDIDATES_STATES.has(state) ? state : null;
}

/** The label/title/detail triple one signal key maps to, or null for an unrecognized key. */
function signalMeta(signal: string): { label: string; title: string; detail: string } | null {
  const pass = PASS_SIGNAL_LABELS[signal];
  if (pass !== undefined) return { ...pass, detail: pass.detail ?? '' };
  const queueState = queueSignalState(signal);
  if (queueState !== null) {
    const meta = QUEUE_STATE_TEXT[queueState];
    return { label: meta.label, title: meta.title, detail: meta.detail };
  }
  const candidatesState = candidatesSignalState(signal);
  if (candidatesState !== null) {
    const meta = CANDIDATES_STATE_TEXT[candidatesState];
    return { label: meta.label, title: meta.title, detail: meta.detail };
  }
  return null;
}

function daysText(days: ReadonlySet<string>): string {
  const sorted = [...days].sort();
  if (sorted.length <= 3) return sorted.join(', ');
  return `${sorted.slice(0, 3).join(', ')} and ${sorted.length - 3} more`;
}

function cellPrompt(accum: SignalAccum, meta: { label: string; detail: string }): string {
  const examples = accum.examples.length === 0 ? '' : ` Example pass details: ${accum.examples.map((e) => `"${e}"`).join('; ')}.`;
  const fix = meta.detail === ''
    ? 'Find which stage is actually failing: reproduce the probe by hand — `phm fleet test-supply --emit-existing /tmp/existing.json --emit-candidates /tmp/candidates.json` against the fleet checkout, then a dry-run `phm fleet test-supply --candidates /tmp/candidates.json --existing /tmp/existing.json` — and check whether the child spawn, the checkout path, the queue path or the inventory bounds are what broke. A signal that fires on every pass may be a designed absence misclassified — verify against docs/TEST-SUPPLY.md before changing machinery.'
    : meta.detail;
  return [
    `Phantom's scheduled test-supply probe keeps recording '${accum.signal}': ${accum.rows} adverse pass row(s) inside the evidence window across ${accum.days.size} distinct UTC day(s) (${daysText(accum.days)}), the self-improvement work this backlog exists for.`,
    '',
    `The pass is the daemon's test-supply-probe off-tick job: it scans the fleet checkout for vitest cases (the same inventoryTestCases the --emit flags use), reads router-queue.md through the gate's 1 MiB contract and dry-runs planTestSupply — ${meta.label}.`,
    '',
    EVIDENCE,
    '',
    fix + examples,
    '',
    NO_CHANGE,
    '',
  ].join('\n');
}

function probeItem(accum: SignalAccum, meta: { label: string; title: string; detail: string }, repo: string): CloudBacklogItem {
  const id = `test-supply-probe-${accum.signal}-${sha(accum.signal)}`;
  return {
    id,
    title: `${meta.title} (${accum.signal})`.slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(accum, meta),
    area: 'test-supply',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function degradedSourceItem(journalState: string, repo: string): CloudBacklogItem {
  const id = `test-supply-probe-journal-${sha(`degraded-${journalState}`)}`;
  return {
    id,
    title: `Test-supply probe journal is ${journalState}`.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's test-supply probe pass journal (<runs>/metrics/improve-test-supply-probe.jsonl) reports '${journalState}' on the bounded tail read — the pass may be healthy but its evidence cannot fold, so recurring probe failures and the measured supply tallies stay invisible to this feed.`,
      '',
      EVIDENCE,
      '',
      `Check the file's permissions, custody and whether a non-regular file sits at the journal path; the writer creates it lazily on the first pass, so 'missing' is a clean empty source while '${journalState}' is degraded evidence.`,
      '',
      NO_CHANGE,
      '',
    ].join('\n'),
    area: 'test-supply',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the test-supply probe pass journal's recurring
 * adverse signals. Total: any read failure yields no items rather than
 * throwing into discovery.
 */
export async function testSupplyProbePassBacklogItems(opts: TestSupplyProbePassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env.startsWith('/') ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? testSupplyProbePassJournalPath(runsDir);
    const windowMs = (opts.windowHours ?? TEST_SUPPLY_PROBE_WINDOW_HOURS) * 3_600_000;
    const nowMs = (opts.now ?? new Date()).getTime();
    const tail = await readLedgerTail(journalPath, TEST_SUPPLY_PROBE_PASS_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedSourceItem(tail.state, repo)];
    const rows: TestSupplyProbePassRow[] = [];
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; }
      const row = projectRow(parsed);
      if (row !== null) rows.push(row);
    }
    const fold = foldTestSupplyProbePasses(rows, nowMs, windowMs);
    const items: CloudBacklogItem[] = [];
    const cells = testSupplyProbePassCells(fold);
    for (const accum of cells) {
      const meta = signalMeta(accum.signal);
      if (meta === null) continue;
      items.push(probeItem(accum, meta, repo));
      if (items.length >= (opts.limit ?? TEST_SUPPLY_PROBE_BACKLOG_MAX_ITEMS)) break;
    }
    return items.slice(0, TEST_SUPPLY_PROBE_ITEM_HARD_MAX);
  } catch {
    return [];
  }
}
