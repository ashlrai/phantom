/**
 * Scorecard-snapshot pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. The daemon's `scorecard-snapshot` off-tick job
 * (src/core/daemon/loop.ts) offers snapshotScorecardIfDue
 * (src/core/fleet/scorecard.ts) on the self-improvement cadence —
 * every twentieth maintenance tick while selfImprove is armed — which
 * appends the daily '7d' and '30d' fleet scorecard snapshots to
 * ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl: the journal
 * readScorecardTrend, the Growth charts, the fleet-history API and the
 * scorecard trend/history/source backlog feeds all read. Until
 * scorecard-snapshot-pass-journal.ts the pass's whole verdict —
 * {wrote, state, failedWindows?} — was reduced to the tick ledger's
 * ok/skipped/degraded record: a due append refused
 * ('append-failed', with the failed window(s)) or the defensive catch
 * firing ('error' — a history read, a computeFleetScorecard or an
 * appendScorecardSnapshot threw inside) degraded the phase, but the
 * per-pass record itself was dropped, and a pass that threw before
 * reporting (a module load or contract failure — the function is
 * contracted never to throw) left only the tick ledger's error bit.
 * appendScorecardSnapshotPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-scorecard-snapshot.jsonl — 'wrote',
 * 'fresh' and 'unsupported' rows included, so the journal doubles as
 * the pass's heartbeat — plus 'pass-error' rows for passes that threw
 * before reporting. scorecardSnapshotPassBacklogItems folds that
 * journal into discoverBacklog.
 *
 * The consequence feeds cannot attribute the failure this journal
 * records: scorecard-history-backlog.ts watches the history journal's
 * own freshness and goes quiet on exactly the states this fold names
 * (a refused append leaves the journal looking merely stale, and a
 * pass that never ran is indistinguishable from the designed
 * console-driven quiet its doc describes), while the cadence feed
 * (pass-journal-cadence-backlog.ts) watches only the pass journal's
 * heartbeat, not its signal content. A refused daily append recurring
 * across days is precisely the frozen-journal case the history feed
 * reports as 'journal-stale' without naming the producer that failed
 * to write — this fold names it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network, git or
 *    gh is touched. A missing journal is a clean empty source — the
 *    writer creates it lazily on the first pass; an unreadable or
 *    non-file one yields the degraded-source item alone rather than
 *    folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at SCORECARD_SNAPSHOT_MIN_PASSES adverse
 *    rows inside the window AND SCORECARD_SNAPSHOT_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    SCORECARD_SNAPSHOT_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the pass has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring. Any signal string the writer records folds
 *    — the named keys get their titles, and an unrecognized key still
 *    emits under its own recorded name.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed on the off-tick cadence — three designed
 *    silences this fold cannot see (the self-improvement flag lives in
 *    fleet config the backlog does not read, and a stopped daemon
 *    journals nothing anywhere). Silence is a designed absence here,
 *    the same call the sibling pass feeds make for their on-cadence
 *    jobs; the pass-journal cadence feed owns staleness, and the
 *    degraded journal and recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's scorecard
 *    pipeline and carries no repository column — items emit only when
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
  SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE,
  SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS,
  SCORECARD_SNAPSHOT_PASS_MAX_SIGNALS,
} from './scorecard-snapshot-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const SCORECARD_SNAPSHOT_BACKLOG_MAX_ITEMS = 8;
const SCORECARD_SNAPSHOT_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const SCORECARD_SNAPSHOT_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const SCORECARD_SNAPSHOT_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const SCORECARD_SNAPSHOT_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick
 * and self-throttles its appends to one per 24h, so a day of silence
 * already means many missed cadences or a recovered condition.
 */
export const SCORECARD_SNAPSHOT_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const SCORECARD_SNAPSHOT_TAIL_BYTES = 512 * 1024;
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
const SCORECARD_SNAPSHOT_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass reported or threw an error — snapshotScorecardIfDue\'s defensive catch fired (a scorecard-history read, computeFleetScorecard or appendScorecardSnapshot threw inside and the catch discarded the tallies), or the daemon job failed before the pass could report (a module load or contract failure — the function is contracted never to throw)',
    title: 'Scorecard snapshot pass keeps failing',
  },
  'append-failed': {
    label: 'both scorecard windows were due (no fresh snapshot inside the 24h interval) but at least one appendScorecardSnapshot returned false — the daily scorecard-history journal keeps missing writes it was scheduled to land, so the trend fold\'s freshness gate, the Growth charts and the fleet-history API read a frozen journal while the pass itself keeps running; the failed window(s) ride detail as failed=<csv>',
    title: 'Scorecard snapshot appends keep being refused',
  },
};

export interface ScorecardSnapshotPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-scorecard-snapshot.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-scorecard-snapshot.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default SCORECARD_SNAPSHOT_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default SCORECARD_SNAPSHOT_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface ScorecardSnapshotPassRow {
  atMs: number;
  state: 'ok' | 'degraded' | 'error';
  signals: string[];
  /** The pass's own compact evidence line, when the writer recorded one. */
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
function projectRow(value: unknown): ScorecardSnapshotPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > SCORECARD_SNAPSHOT_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as ScorecardSnapshotPassRow['state'],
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

export interface ScorecardSnapshotPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: ScorecardSnapshotPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: ScorecardSnapshotPassRow | null;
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
export function foldScorecardSnapshotPasses(
  rows: readonly ScorecardSnapshotPassRow[],
  nowMs: number,
  windowMs: number,
): ScorecardSnapshotPassFold {
  const fold: ScorecardSnapshotPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + SCORECARD_SNAPSHOT_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: ScorecardSnapshotPassRow | null = null;
  let newestClean: ScorecardSnapshotPassRow | null = null;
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
export function scorecardSnapshotPassCells(fold: ScorecardSnapshotPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - SCORECARD_SNAPSHOT_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < SCORECARD_SNAPSHOT_MIN_PASSES || accum.days.size < SCORECARD_SNAPSHOT_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-scorecard-snapshot.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendScorecardSnapshotPass / appendScorecardSnapshotPassError in src/core/improve/scorecard-snapshot-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of the daemon\'s scorecard-snapshot off-tick job, which offers snapshotScorecardIfDue (src/core/fleet/scorecard.ts) on the self-improvement cadence and appends the daily \'7d\' and \'30d\' fleet scorecard snapshots to ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl, the journal readScorecardTrend, the Growth charts, the fleet-history API and the scorecard trend/history/source backlog feeds all read. The snapshot self-throttles to one append attempt per 24h against the persisted history and never throws: \'wrote\' appended both windows, \'fresh\' found both inside the interval, \'unsupported\' is the win32 custody boundary, \'append-failed\' means a due append returned false (failedWindows names them), and \'error\' is the defensive catch-all.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the scorecard-snapshot job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the host is win32 (persistence is withheld by design — every pass records the designed-absence \'unsupported\' state with no signal), the fleet genuinely has no scorecard evidence yet (a first-run install whose history journal legitimately does not exist reads the same missing-journal clean source — check ~/.ashlr/scorecard-history exists and parses before treating an absent history as dark evidence), or repairing the cause needs an owner decision (credentials, billing, a protected gate, gh auth, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

function signalKindText(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the scorecard-snapshot pass — it keeps recording '${signal}'`
    : `the scorecard-snapshot pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Scorecard snapshot keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: ScorecardSnapshotPassFold, repo: string): string {
  const windowDays = Math.round(SCORECARD_SNAPSHOT_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled fleet-scorecard snapshot on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${SCORECARD_SNAPSHOT_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the daily scorecard-history journal behind the trend fold, the Growth charts, the fleet-history API and the scorecard improvement feeds is degraded while the daemon looks healthy.`,
    '',
    `The scorecard-snapshot off-tick job (launched from src/core/daemon/loop.ts on the self-improvement cadence) calls snapshotScorecardIfDue, which appends one '7d' and one '30d' snapshot per due pass to ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl under the Phantom home — the journal those consumers read. The pass self-throttles to one append attempt per 24h against the persisted history and never throws; its whole verdict is {wrote, state, failedWindows?}, so a refused append or a thrown-inside pass used to leave only the tick ledger's degraded record with no durable per-pass trace. '${accum.signal}' is the writer's own classification of that verdict; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps firing: for 'append-failed' reproduce the append path — readScorecardHistory's bounded newest-first read decides which windows are due, computeFleetScorecard computes each window's scorecard, and appendScorecardSnapshot performs the custody-checked write under ~/.ashlr/scorecard-history; a false return means the write boundary refused (a non-regular file at the partition path, a permission or custody failure, a torn environment) while the pass kept reporting — the detail's failed=<csv> names which window(s) missed. For 'pass-error' check what the defensive catch swallowed: the result carries no error text by design, so reproduce snapshotScorecardIfDue under the same ASHLR_HOME and watch which of the history read, the scorecard compute or the append throws; a pass that threw before reporting (appendScorecardSnapshotPassError rows carry the bounded error text in detail) points at the daemon job's own module load or contract instead. A designed absence — 'fresh' inside the 24h throttle, 'unsupported' on win32, a missing history journal on a first-run install, self-improvement off — emits no signal and is expected, not a failure. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `scorecard-snapshot-pass-degraded-${sha(`scorecard-snapshot-pass-degraded:${state}`)}`;
  return {
    id,
    title: 'Scorecard snapshot pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's scorecard snapshot pass journal at metrics/improve-scorecard-snapshot.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled snapshot producer writes can no longer be folded, so a degraded or dead scorecard pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendScorecardSnapshotPass functions in src/core/improve/scorecard-snapshot-pass-journal.ts inside the daemon\'s scorecard-snapshot off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no scorecard-snapshot pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'scorecard-snapshot',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: ScorecardSnapshotPassFold, repo: string): CloudBacklogItem {
  return {
    id: `scorecard-snapshot-pass-${sha(`scorecard-snapshot-pass:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'scorecard-snapshot',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the scorecard-snapshot
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon —
 * the pass-journal cadence feed owns staleness.
 */
export async function scorecardSnapshotPassBacklogItems(opts: ScorecardSnapshotPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : SCORECARD_SNAPSHOT_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, SCORECARD_SNAPSHOT_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: ScorecardSnapshotPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldScorecardSnapshotPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = scorecardSnapshotPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? SCORECARD_SNAPSHOT_BACKLOG_MAX_ITEMS, SCORECARD_SNAPSHOT_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
