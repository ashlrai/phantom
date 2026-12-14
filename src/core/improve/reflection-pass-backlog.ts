/**
 * Reflection pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. The daemon's `reflection` job
 * (src/core/daemon/loop.ts) runs runReflectionCycle
 * (src/core/learn/reflect.ts) every twentieth maintenance tick while
 * foundry.selfImprove is armed — the self-improvement write-back
 * itself: buildReflection scores the org's bounded swarm history into
 * a ReflectionReport, saveReport persists the snapshot the next cycle
 * diffs against, distillAndPersist lands recurring successful patterns
 * as genome playbook entries, and deriveTuning -> recordHypotheses
 * turns the report's recurring failures into OPEN harness hypotheses.
 * Until reflection-pass-journal.ts its whole ReflectionCycleResult —
 * {report, reportPath, playbooks, tuning} — was returned to the tick
 * wrapper and dropped after a coarse failure check that threw one
 * aggregated error: a pass whose swarm-history read failed silently
 * into an empty corpus, whose playbook distillation threw, whose
 * genome appends partially refused, or whose tuning derivation threw
 * looked identical to a healthy cycle over a quiet window, and a pass
 * that threw before reporting left only the tick ledger's error bit.
 * reflection-report-backlog.ts reads the persisted snapshots, but it
 * cannot see a cycle that failed before saveReport or a report that
 * persisted while its write-back stages failed.
 * appendReflectionPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed armed pass to
 * <runsDir>/metrics/improve-reflection.jsonl — healthy passes included,
 * so the journal doubles as the pass's heartbeat — plus 'pass-error'
 * rows for passes that threw before reporting.
 * reflectionPassBacklogItems folds that journal into discoverBacklog.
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
 *    signal cell emits only at REFLECTION_SYNC_MIN_PASSES adverse
 *    rows inside the window AND REFLECTION_SYNC_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    REFLECTION_SYNC_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the pass has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    self-improvement is armed, off-tick maintenance is enabled and
 *    the tick count lands on the cadence — designed silences this
 *    fold cannot see (the self-improvement flag lives in fleet config
 *    the backlog does not read, and a stopped daemon journals nothing
 *    anywhere). Silence is a designed absence here, the same call the
 *    sibling pass feeds make for their on-cadence jobs; the degraded
 *    journal and recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's
 *    reflection cycle — items emit only when the backlog target's
 *    repository name is 'phantom', the same last-segment rule the
 *    sibling feeds apply. Dedup is downstream: the item id hashes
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
  REFLECTION_PASS_JOURNAL_RELATIVE,
  REFLECTION_PASS_MAX_DETAIL_CHARS,
  REFLECTION_PASS_MAX_SIGNALS,
} from './reflection-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const REFLECTION_SYNC_BACKLOG_MAX_ITEMS = 8;
const REFLECTION_SYNC_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const REFLECTION_SYNC_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const REFLECTION_SYNC_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const REFLECTION_SYNC_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const REFLECTION_SYNC_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const REFLECTION_SYNC_TAIL_BYTES = 512 * 1024;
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
const REFLECTION_SYNC_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the writer's signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the reflection pass threw before reporting — a module load or contract failure inside the cycle (runReflectionCycle is contracted never to throw, so this is an import or unexpected failure)',
    title: 'Reflection cycle keeps failing before reporting',
  },
  'report-not-persisted': {
    label: 'the reflection report snapshot failed to persist — saveReport threw or refused, so no snapshot landed and the next cycle has no prior to delta against',
    title: 'Reflection report snapshot keeps failing to persist',
  },
  'playbook-distill-failed': {
    label: 'playbook distillation threw inside the cycle — distillAndPersist\'s whole result was discarded, so no recovery playbook reached the genome hub this pass',
    title: 'Reflection playbook distillation keeps failing',
  },
  'playbook-persist-partial': {
    label: 'fewer distilled playbooks persisted to the genome hub than were distilled — some appendHubEntry calls threw, so part of the recovered knowledge never landed',
    title: 'Reflection playbook persists keep landing partially',
  },
  'tuning-failed': {
    label: 'the tuning derivation or hypothesis recording threw — this report\'s recurring failures never became OPEN harness hypotheses',
    title: 'Reflection tuning derivation keeps failing',
  },
  'empty-report': {
    label: 'the reflection report analyzed zero swarm runs — either the fleet genuinely ran no swarm jobs in the window or the swarm-history read failed silently into the same empty list, and every downstream write-back (delta, playbooks, tuning) is vacuous on zero input',
    title: 'Reflection cycle keeps analyzing zero swarm runs',
  },
};

export interface ReflectionPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-reflection.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-reflection.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default REFLECTION_SYNC_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default REFLECTION_SYNC_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface ReflectionPassRow {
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
function projectRow(value: unknown): ReflectionPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > REFLECTION_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > REFLECTION_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as ReflectionPassRow['state'],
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

export interface ReflectionPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: ReflectionPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: ReflectionPassRow | null;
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
export function foldReflectionPasses(
  rows: readonly ReflectionPassRow[],
  nowMs: number,
  windowMs: number,
): ReflectionPassFold {
  const fold: ReflectionPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + REFLECTION_SYNC_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: ReflectionPassRow | null = null;
  let newestClean: ReflectionPassRow | null = null;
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
export function reflectionPassCells(fold: ReflectionPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - REFLECTION_SYNC_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < REFLECTION_SYNC_MIN_PASSES || accum.days.size < REFLECTION_SYNC_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-reflection.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendReflectionPass / appendReflectionPassError in src/core/improve/reflection-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of runReflectionCycle (src/core/learn/reflect.ts), the daemon\'s reflection off-tick job that scores the org\'s bounded swarm history into a ReflectionReport, persists the snapshot the next cycle diffs against, distills recurring successful patterns into genome playbook entries and records the report\'s recurring failures as OPEN harness hypotheses on the self-improvement cadence. Until the journal existed the pass\'s whole result was dropped after a coarse failure check — every write-back stage failure looked identical to a healthy cycle over a quiet window, and a pass that threw before reporting left only the tick ledger\'s error bit.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the reflection job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet genuinely ran no swarm jobs in the window or too few successful ones to distill playbooks (for \'empty-report\' count swarm records under the swarm store directly — a quiet fleet and a dark history read both fold to zero analyzed, so check whether listSwarms\' source files exist and parse; for a zero-playbook pass verify the distiller\'s support floor against the report\'s done count), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

function signalKindText(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the reflection pass — it keeps recording '${signal}'`
    : `the reflection pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Reflection cycle keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: ReflectionPassFold, repo: string): string {
  const windowDays = Math.round(REFLECTION_SYNC_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled reflection cycle on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${REFLECTION_SYNC_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the self-improvement write-back is degraded while the daemon looks healthy.`,
    '',
    `The reflection job (runReflectionCycle in src/core/learn/reflect.ts, launched from src/core/daemon/loop.ts every twentieth self-improvement tick) is the learn write-back itself — it scores the org's bounded swarm history into a ReflectionReport, persists the snapshot the next cycle diffs against, distills recurring successful patterns into genome playbook entries and records the report's recurring failures as OPEN harness hypotheses. Until appendReflectionPass journaled each pass the tick wrapper kept only the ok/degraded verdict — every stage failure the cycle computed was discarded into one aggregated throw — and a pass that threw before reporting left only the tick ledger's error bit. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'report-not-persisted' check ~/.ashlr/learn/ (note learnDir() resolves under os.homedir(), not $ASHLR_HOME) — writability, ownership and mode — and whether saveReport's atomic write is refusing; for 'playbook-distill-failed' reproduce distillAndPersist over the same swarm corpus and find which stage threw (the cycle catches it and keeps the default empty result, so the real outcome is unknown — the journal marks the counts unreported rather than zero); for 'playbook-persist-partial' compare the row's pb=<distilled>/<persisted> tally against appendHubEntry's refusals on ~/.ashlr/genome/hub.jsonl; for 'tuning-failed' run deriveTuning and recordHypotheses over the newest persisted report snapshot and find which threw; for 'empty-report' count the swarm-history records listSwarms reads and check whether the read itself is failing silently into the empty list buildReflection catches — a persistently zero analyzed count over a fleet that does run swarm jobs means the history source is dark. A designed absence — self-improvement off (the job never launches), an aborted pass, a mid-cycle flag flip (no row is written), a first snapshot's absent delta prior, or too few successful swarms to meet the distiller's support floor — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `reflection-pass-degraded-${sha(`reflection-pass-degraded:${state}`)}`;
  return {
    id,
    title: 'Reflection pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's reflection pass journal at metrics/improve-reflection.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled reflection cycle writes can no longer be folded, so a degraded or dead learn write-back pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendReflectionPass functions in src/core/improve/reflection-pass-journal.ts inside the daemon\'s reflection job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no reflection pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'reflection',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: ReflectionPassFold, repo: string): CloudBacklogItem {
  return {
    id: `reflection-pass-${sha(`reflection-pass:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'reflection',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the reflection pass
 * journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon.
 */
export async function reflectionPassBacklogItems(opts: ReflectionPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, REFLECTION_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : REFLECTION_SYNC_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, REFLECTION_SYNC_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: ReflectionPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldReflectionPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = reflectionPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? REFLECTION_SYNC_BACKLOG_MAX_ITEMS, REFLECTION_SYNC_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
