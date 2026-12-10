/**
 * CI-rerun maintenance pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. runCiRerunMaintenance
 * (src/core/fleet/ci-rerun.ts) is the daemon's `ci-rerun` off-tick job —
 * launched from src/core/daemon/loop.ts on its own wall-clock interval
 * (ciRerun.intervalMinutes, default 10) while ciRerun.repos is
 * configured — which re-analyzes each configured repository's CI
 * baseline, fires `gh run rerun --failed` for probable-flake groups
 * under the hourly cap, drains pending verdict reads and enqueues
 * baseline/flake fixes when authority allows. Its per-event evidence
 * already reaches two surfaces: ci-reruns/journal.jsonl (the
 * attempt/ok/failed/verdict rows ciRerunBacklogItems folds into
 * recurring fail-verdict, call-failure, expired-verdict and orphan
 * items) and ci-reruns/status.json (the latest pass's per-repo
 * tallies, overwritten every pass, shown by `phm daemon status`).
 * What neither carries is the PASS verdict across time: a repo whose
 * whole maintenance pass threw survives only as passError inside the
 * next status.json write and once as the tick ledger's joined error
 * string; analyzer partial-input errors, a kill-gated enqueue path,
 * a saturated hourly rerun budget and thrown-before-reporting passes
 * (a status-file write failure escapes the per-repo catch) all looked
 * identical to a healthy quiet pass — until
 * ci-rerun-pass-journal.ts began appending one bounded {v:1, at,
 * state, signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-ci-rerun.jsonl, healthy passes included so
 * the journal doubles as the pass's heartbeat.
 * ciRerunPassBacklogItems folds that journal into discoverBacklog.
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
 *    signal cell emits only at CI_RERUN_MIN_PASSES adverse rows
 *    inside the window AND CI_RERUN_MIN_DAYS distinct UTC days,
 *    only while the signal's last sighting sits inside the
 *    CI_RERUN_SIGNAL_RECENT_HOURS recency bound, and only while no
 *    signal-free pass has landed after that sighting — a condition
 *    the pass has since recovered from never queues a session, and
 *    rotating failure modes each stay reportable while they keep
 *    occurring. Any signal string the writer records folds — the
 *    known keys get their named titles, and a pass-level key outside
 *    the label table still emits under its own recorded name.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    ciRerun.repos is configured and off-tick maintenance is enabled
 *    — designed silences this fold cannot see (the config lives in
 *    fleet config the backlog does not read, and a stopped daemon
 *    journals nothing anywhere). Silence is a designed absence here,
 *    the same call the sibling pass feeds make for their on-cadence
 *    jobs; the degraded journal and recurring-signal cells are the
 *    whole feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and its configured repositories — items emit only when the
 *    backlog target's repository name is 'phantom', the same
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
  CI_RERUN_PASS_JOURNAL_RELATIVE,
  CI_RERUN_PASS_MAX_DETAIL_CHARS,
  CI_RERUN_PASS_MAX_SIGNALS,
} from './ci-rerun-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const CI_RERUN_BACKLOG_MAX_ITEMS = 8;
const CI_RERUN_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const CI_RERUN_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const CI_RERUN_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const CI_RERUN_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs on its own interval (default 10
 * minutes) while configured, so a day of silence already means many
 * missed intervals or a recovered condition.
 */
export const CI_RERUN_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per interval pass keeps months inside this. */
const CI_RERUN_TAIL_BYTES = 512 * 1024;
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
const CI_RERUN_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass threw before reporting — a module load, deadline or status-file write failure inside the ci-rerun off-tick job, so the whole maintenance pass left no tallies',
    title: 'CI-rerun maintenance pass keeps failing',
  },
  'pass-aborted': {
    label: 'the pass reported status:\'aborted\' — the off-tick signal fired mid-maintenance and the pass measured only a partial window',
    title: 'CI-rerun pass keeps aborting mid-flight',
  },
  'repo-pass-error': {
    label: 'at least one configured repo recorded passError — that repo\'s whole maintenance pass threw (analyzer failure, journal append failure or a gh fault escaping the per-call catch), the failing repo names ride detail, and the off-tick job settles the run degraded naming each',
    title: 'CI-rerun keeps failing whole-repo passes',
  },
  'repo-errors': {
    label: 'at least one repo\'s status.errors is non-empty — the analyzer\'s own partial-input markers (truncated or unreadable gh evidence, conflicting heads) inside an otherwise completed pass',
    title: 'CI-rerun analyzer keeps reporting degraded evidence',
  },
  'queue-blocked': {
    label: 'at least one repo\'s queueBlocked names the kill-on-or-unknown token while probable-flake or shared-baseline evidence existed to enqueue — the rerun/flake-fix queue path is gated by a KILL state that is on or unreadable',
    title: 'CI-rerun fix enqueue keeps hitting the kill gate',
  },
  'cap-saturated': {
    label: 'at least one repo recorded skippedCap — eligible probable-flake runs skipped because the pass\'s hourly attempt budget (maxPerHour) was already spent, flake demand exceeding the rerun budget',
    title: 'CI-rerun keeps exceeding its hourly rerun budget',
  },
  'no-repos': {
    label: 'the pass returned an empty repo map — configured repos never reached maintenance, a contract drift or foreign-caller shape the daemon job cannot produce',
    title: 'CI-rerun pass keeps reporting no repos',
  },
};

export interface CiRerunPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-ci-rerun.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-ci-rerun.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default CI_RERUN_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default CI_RERUN_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface CiRerunPassRow {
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
function projectRow(value: unknown): CiRerunPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > CI_RERUN_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > CI_RERUN_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as CiRerunPassRow['state'],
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

export interface CiRerunPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: CiRerunPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: CiRerunPassRow | null;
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
export function foldCiRerunPasses(
  rows: readonly CiRerunPassRow[],
  nowMs: number,
  windowMs: number,
): CiRerunPassFold {
  const fold: CiRerunPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + CI_RERUN_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: CiRerunPassRow | null = null;
  let newestClean: CiRerunPassRow | null = null;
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
export function ciRerunPassCells(fold: CiRerunPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - CI_RERUN_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < CI_RERUN_MIN_PASSES || accum.days.size < CI_RERUN_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-ci-rerun.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendCiRerunPass / appendCiRerunPassError in src/core/improve/ci-rerun-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of runCiRerunMaintenance (src/core/fleet/ci-rerun.ts), the daemon\'s ci-rerun off-tick job that re-analyzes each configured repository\'s CI baseline, fires `gh run rerun --failed` for probable-flake groups under the hourly cap, drains pending verdict reads and enqueues baseline/flake fixes when authority allows — on the ciRerun.intervalMinutes cadence (default 10) while ciRerun.repos is configured. Until the journal existed the pass\'s whole per-repo status was overwritten by the next ci-reruns/status.json write and reduced to the tick ledger\'s degraded bit: a repo whose whole maintenance pass threw, analyzer partial-input errors, a kill-gated enqueue path, a saturated hourly rerun budget or a thrown-before-reporting pass all looked identical to a healthy quiet pass.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), ciRerun was unconfigured or off-tick maintenance was disabled (the job launches only while ciRerun.repos is set — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the kill-on-or-unknown gate reflects a deliberate KILL the operator set (verify the kill switch state directly — an \'autonomy-off\' queueBlocked alone emits no signal by design), the hourly cap saturation reflects a deliberate maxPerHour budget doing its job (raise it only if the flake rate genuinely exceeds it — that is a config decision, not a defect), or repairing the cause needs an owner decision (credentials, billing, a protected gate, gh auth, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

function signalKindText(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the ci-rerun pass — it keeps recording '${signal}'`
    : `the ci-rerun pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `CI-rerun pass keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: CiRerunPassFold, repo: string): string {
  const windowDays = Math.round(CI_RERUN_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled CI-rerun maintenance on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${CI_RERUN_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the probable-flake rerun, verdict-drain and fix-enqueue machinery is degraded while the daemon looks healthy.`,
    '',
    `The ci-rerun off-tick job (runCiRerunMaintenance in src/core/fleet/ci-rerun.ts, launched from src/core/daemon/loop.ts on the ciRerun.intervalMinutes cadence while ciRerun.repos is configured) re-analyzes each configured repository's CI baseline, fires \`gh run rerun --failed\` for probable-flake groups under the hourly cap, drains pending verdict reads and enqueues baseline/flake fixes when authority allows. Its per-event evidence lands in ci-reruns/journal.jsonl (the rows \`phm ci reruns --json\` and ciRerunBacklogItems read) and its latest per-repo tallies in ci-reruns/status.json (\`phm daemon status --json\` .ciReruns) — but status.json is overwritten every pass, so a repo whose whole maintenance pass threw, analyzer partial-input errors, a kill-gated enqueue path, a saturated hourly budget or a thrown-before-reporting pass used to leave only the tick ledger's degraded bit and a joined error string, never counted across passes. '${accum.signal}' is the writer's own classification of those pass outcomes; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'repo-pass-error' the detail's failRepos= names the repos whose whole pass threw — reproduce with \`phm ci baseline --json <repo>\` or read ci-reruns/status.json's per-repo passError for the bounded cause (analyzer failure, journal append failure under ci-reruns/, a gh fault escaping the per-call catch), and check the daemon's ci-rerun off-tick deadline (TICK_PHASE_CI_RERUN_MS in src/core/daemon); for 'repo-errors' inspect the analyzer's partial-input markers — the detail's repoErrs= count aggregates status.errors entries (truncated or unreadable gh evidence, conflicting heads for a workflow run), so check gh auth, quota and rate limits first; for 'queue-blocked' verify whether the KILL switch is genuinely on or its state read is stuck unknown — the gate holds baseline/flake-fix enqueues only while probable-flake or shared-baseline evidence exists, and an 'autonomy-off' token alone is a deliberate disarm that emits no signal; for 'cap-saturated' compare the detail's skipCap= tallies against ciRerun.maxPerHour — persistent saturation means probable-flake demand exceeds the hourly rerun budget, a config decision rather than a defect; for 'pass-error'/'pass-aborted'/'no-repos' the pass left no per-repo tallies — check the off-tick job's module load, the ci-reruns/ directory's writability (status.json writes atomically through a tmp+rename) and the daemon tick ledger's ci-rerun phase records. A designed absence — ciRerun unconfigured, skippedDuplicate tallies, verdict pending counts, transient failed rerun calls the event-journal feed already owns, an autonomy-off gate — emits no signal and still journals its tallies. If the streak was a bounded incident the later passes recovered from, self-improvement was off, or the cause needs an owner decision, report no-change and name the evidence. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `ci-rerun-pass-degraded-${sha(`ci-rerun-pass-degraded:${state}`)}`;
  return {
    id,
    title: 'CI-rerun pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's CI-rerun pass journal at metrics/improve-ci-rerun.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled rerun maintenance writes can no longer be folded, so a degraded or dead flake-rerun pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendCiRerunPass functions in src/core/improve/ci-rerun-pass-journal.ts inside the daemon\'s ci-rerun off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no ci-rerun pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'ci-rerun',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: CiRerunPassFold, repo: string): CloudBacklogItem {
  return {
    id: `ci-rerun-pass-${sha(`ci-rerun-pass:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'ci-rerun',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the CI-rerun pass
 * journal. Total: a missing journal yields no items (no pass has been
 * recorded — a clean empty source), an unreadable or non-file journal
 * yields the degraded-source item alone, and any read or fold failure
 * yields no items rather than throwing into discovery. There is
 * deliberately no stall item: the pass launches only while ciRerun.repos
 * is configured on the off-tick cadence, so silence is a designed
 * absence this fold cannot distinguish from a dead daemon.
 */
export async function ciRerunPassBacklogItems(opts: CiRerunPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, CI_RERUN_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : CI_RERUN_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, CI_RERUN_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: CiRerunPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldCiRerunPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = ciRerunPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? CI_RERUN_BACKLOG_MAX_ITEMS, CI_RERUN_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
