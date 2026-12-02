/**
 * Dispatchd disk-guard launch-gate verdicts → self-improvement backlog items.
 *
 * Every dispatchd tick measures free space on the runs volume
 * (statvfs on ~/.ashlr-runs, failing closed to 0.0 when unreadable) and
 * derives two launch gates from it — disk_reuse_only below
 * DISK_REUSE_ONLY_GB (env, default 100) and disk_hard_stop below
 * DISK_HARD_STOP_GB (env, default 30) — then records the verdicts
 * through ev() to the runs-ROOT <runs>/dispatch-events.log:
 *
 *   YYYY-MM-DD HH:MM:SS DISKGUARD hard_stop <free>G < <threshold>G, no launches
 *   YYYY-MM-DD HH:MM:SS DISKGUARD defer <job> <free>G
 *
 *   - hard_stop fires once per tick, unconditionally, while free disk
 *     reads under the hard-stop threshold — before the launch-scan
 *     guard, so pause and load-gate states do not suppress it. While
 *     it holds, the whole candidate scan is skipped: no launches at
 *     all, reaps still run. The line carries the measured free GB and
 *     the configured threshold (%.0f renderings). A recorded 0G is as
 *     much the statvfs-failure fail-closed sentinel as measured
 *     exhaustion — the reader cannot distinguish them and neither
 *     can this fold.
 *   - defer fires inside the launch scan, once per job per
 *     launch-free stretch, while reuse-only mode is active and the
 *     job's kind prefix is not one of REUSE_KINDS (FIXUP, LAND,
 *     SALVAGE — the kinds whose worktrees get reused). The job stays
 *     in ready.tsv and its queue/run/<job>.diskguard marker suppresses
 *     repeat rows until the job launches (the launch path removes the
 *     marker), so each row is one job's recorded deferral — distinct
 *     jobs are the recurrence measure. The configured reuse-only
 *     threshold is NOT on the line; disk-maint.v1 reports carry it as
 *     diskguardReuseOnlyGb and src/core/fleet/disk-gate.ts computes
 *     the same live reading.
 *
 * The two kinds are structurally exclusive per tick: the candidate
 * scan only runs when disk_hard_stop is false, so a defer row can
 * never share a tick with a hard_stop row regardless of how the env
 * thresholds are ordered.
 *
 * Until now the family had no reader that folded it into work:
 * disk-backlog folds the host-disk samples and growth history through
 * the fleet's freeze-line verdicts (compact.lanes.raise_freeze_below_gb,
 * default 60 GB) — a capacity trend at a different threshold that
 * never names a deferred job — disk-maint-backlog folds the scheduled
 * maintenance journals' reclaim outcomes, disk-sweep-backlog the
 * fleet sweep's own verdicts, and fleet/disk-gate.ts answers the live
 * reading for point-in-time reports. The reuse-only band (default
 * 100 GB) sits ABOVE the freeze line, so a host can sit in it for
 * weeks with every disk report reading fine while ready jobs keep
 * being deferred; a hard-stop stretch blocks every launch while the
 * same reports may only show a below-freeze hour. Neither verdict —
 * the per-job deferrals nor the per-tick launch suppression — ever
 * became work.
 * diskGuardBacklogItems carries the same tail into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-root dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and
 *    no network is touched. A missing, unreadable or oversized-tail-
 *    miss yields no items. The candidate-order trap applies: the
 *    planner-side queue/dispatch-events.log is a DIFFERENT stream —
 *    this feed reads the runs-root file dispatchd.py's ev() appends
 *    to, never the queue candidate.
 *  - Rows count only under the writer's grammar: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (the log's local
 *    wall time read as UTC, the same convention the sibling
 *    dispatch-events.log folds apply), the DISKGUARD verb, and a body
 *    matching one of the two pinned shapes — 'hard_stop <int>G <
 *    <int>G, no launches' or 'defer <job-id> <int>G' with the job id
 *    inside the producer's JID shape. A defer row whose job token
 *    fails the shape counts malformed; a body outside both grammars
 *    lands in the family's 'unrecognized' drift cell so pinned-writer
 *    drift stays visible instead of bypassing the fold; timestamped
 *    rows that fail the event shape count malformed, never guessed.
 *    Non-DISKGUARD verbs are other feeds' evidence and are skipped.
 *  - Recurring means recorded across days, with the recurrence
 *    measure matched to the attribution the row carries: the defer
 *    cell emits only at DISK_GUARD_MIN_JOBS distinct job ids across
 *    DISK_GUARD_MIN_DAYS distinct UTC days (each row is one job's
 *    recorded deferral, so distinct jobs are the recurrence measure),
 *    while the hard-stop cell — which carries no job attribution —
 *    and the unrecognized drift cell emit on
 *    DISK_GUARD_MIN_ROWS recorded rows across the same day bar. The
 *    day spread is what separates a recurring gate from a one-off
 *    disk incident: hard_stop fires every tick it holds, so a single
 *    bad afternoon produces many rows on one day and never convicts.
 *  - The recorded free-GB readings fold as context: each typed cell
 *    tracks the lowest and highest recorded value so a prompt can say
 *    how deep the gate ran, never a guessed threshold — the
 *    reuse-only threshold is env-configured and absent from defer
 *    rows.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatch machinery and carries no repo column, so items emit
 *    only when the backlog target's repository name is 'phantom' —
 *    the same last-segment rule the sibling fleet-evidence sources
 *    apply. Dedup is downstream: the item id hashes the cell identity
 *    (the detail — never counts, jobs, readings or timestamps), so a
 *    refresh re-derives the same id while the gate keeps firing and a
 *    quiet window simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by the closed detail vocabulary. */
export const DISK_GUARD_MAX_ITEMS = 8;
const DISK_GUARD_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const DISK_GUARD_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (lane-capacity, fleet-ctl-violation, route-journal,
 * ready-lock, remap, devin-route, reap-timeout) read this log at. At
 * the observed dispatch cadence that covers several days of ticks;
 * prompts state any truncation as a lower bound.
 */
export const DISK_GUARD_TAIL_BYTES = 8 * 1024 * 1024;
/** Distinct job ids a defer cell needs inside the window… */
export const DISK_GUARD_MIN_JOBS = 3;
/** …and the hard-stop and drift cells need this many recorded rows… */
export const DISK_GUARD_MIN_ROWS = 3;
/** …all inside this many distinct UTC days. */
export const DISK_GUARD_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file dispatchd.py's ev() appends to (never queue/dispatch-events.log, a different stream). */
export const DISK_GUARD_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: gate evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** The stricter prompt-safe job-id shape used for quoted examples. */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Job-id shape the sibling folds apply to this journal's job tokens (dispatchd.py's JID contract, bounded for prompt safety). */
const JOB_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Example job ids quoted per cell inside one prompt. */
const MAX_EXAMPLE_JOBS = 3;
/** Distinct body samples quoted on the unrecognized cell before the remainder is summarized. */
const MAX_CELL_SAMPLES = 3;
/** Per-sample character cap inside a prompt (bodies are already single-line). */
const MAX_SAMPLE_CHARS = 160;

/** Recorded free-text fields are unbounded; flatten, scrub and cap before display. */
const fieldText = (value: string, max: number): string =>
  scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

export interface DiskGuardItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default DISK_GUARD_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default DISK_GUARD_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The gate verdicts this feed folds; 'unrecognized' is the drift bucket. */
export type DiskGuardDetail = 'hard-stop' | 'defer' | 'unrecognized';

/** One recurring cell: the hard-stop tally, the defer tally, or the drift bucket. */
export interface DiskGuardCell {
  /** 'hard-stop', 'defer' or 'fleet:unrecognized'. */
  cellKey: string;
  detail: DiskGuardDetail;
  /** Distinct job ids inside the window — the recurring count on the defer cell; 0 elsewhere. */
  jobs: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** Total valid rows folded into the cell. */
  rows: number;
  /** Lowest recorded free-GB reading on typed cells; null on the drift cell or when no row carried one. */
  freeGbMin: number | null;
  /** Highest recorded free-GB reading on typed cells; null on the drift cell or when no row carried one. */
  freeGbMax: number | null;
  /** Up to MAX_EXAMPLE_JOBS prompt-safe job ids (defer cell only). */
  examples: string[];
  /** Up to MAX_CELL_SAMPLES recorded bodies on the unrecognized cell, scrubbed and capped; empty on typed cells. */
  samples: string[];
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface DiskGuardFold {
  cells: DiskGuardCell[];
  /** Timestamped DISKGUARD rows whose job token failed its shape, plus other corrupt timestamped rows. */
  malformedLines: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The log's local wall-time stamps carry no zone; reading them as UTC
 * keeps every row on one clock — the same convention
 * lane-capacity-backlog.ts and the other dispatch-events.log folds
 * apply to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

const LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (.*)$/;
/** The writer's verb token — only DISKGUARD rows fold; every other kind is another feed's evidence. */
const VERB = 'DISKGUARD';
/** hard_stop body: 'hard_stop <free>G < <threshold>G, no launches' — %.0f renderings, so signed integers only. */
const HARD_STOP_BODY = /^hard_stop (-?\d+)G < (?:-?\d+)G, no launches$/;
/** defer body: 'defer <job> <free>G' — the %d rendering of the free-GB float, signed integer only. */
const DEFER_BODY = /^defer (\S+) (-?\d+)G$/;

interface ParsedRow {
  ms: number;
  detail: DiskGuardDetail;
  /** Job id on defer rows; null elsewhere. */
  job: string | null;
  /** The recorded free-GB reading on typed rows; null on drift. */
  freeGb: number | null;
  /** The recorded body after the verb — kept verbatim (bounded) as drift evidence. */
  body: string;
}

/**
 * Parse one journal line's post-timestamp remainder into a disk-gate
 * row. Returns null when the line is not a DISKGUARD row at all,
 * 'malformed' when the verb carries an empty body or a defer job token
 * fails the writer's JID shape, a ParsedRow for the two pinned
 * grammars, and an 'unrecognized'-detail ParsedRow for a body outside
 * both so pinned-writer drift stays visible.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  const sp = rest.indexOf(' ');
  const verb = sp === -1 ? rest : rest.slice(0, sp);
  if (verb !== VERB) return null;
  const body = sp === -1 ? '' : rest.slice(sp + 1);
  // A bare verb or a whitespace-only body is corrupt content — the same
  // malformed accounting the sibling folds apply to empty bodies.
  if (body.trim() === '') return 'malformed';

  const drift = (): ParsedRow => ({ ms, detail: 'unrecognized', job: null, freeGb: null, body });

  const hardStop = HARD_STOP_BODY.exec(body);
  if (hardStop !== null) {
    return { ms, detail: 'hard-stop', job: null, freeGb: Number(hardStop[1]), body };
  }
  const defer = DEFER_BODY.exec(body);
  if (defer !== null) {
    if (!JOB_ID.test(defer[1]!)) return 'malformed';
    return { ms, detail: 'defer', job: defer[1]!, freeGb: Number(defer[2]), body };
  }
  return drift();
}

interface Acc {
  jobs: Set<string>;
  days: Set<string>;
  rows: number;
  freeGbMin: number | null;
  freeGbMax: number | null;
  examples: string[];
  samples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

const newAcc = (): Acc => ({
  jobs: new Set(), days: new Set(), rows: 0,
  freeGbMin: null, freeGbMax: null,
  examples: [], samples: [], firstMs: null, lastMs: null,
});

/** Record one row: bump tallies, keep bounded distinct samples/examples, track the UTC day, free-GB range and time bounds. */
const touch = (acc: Acc, ms: number, job: string | null, freeGb: number | null, body: string, keepSample: boolean): void => {
  acc.rows += 1;
  acc.days.add(dayOfMs(ms));
  if (job !== null) acc.jobs.add(job);
  if (freeGb !== null) {
    acc.freeGbMin = acc.freeGbMin === null ? freeGb : Math.min(acc.freeGbMin, freeGb);
    acc.freeGbMax = acc.freeGbMax === null ? freeGb : Math.max(acc.freeGbMax, freeGb);
  }
  if (keepSample && acc.samples.length < MAX_CELL_SAMPLES && !acc.samples.includes(body)) {
    acc.samples.push(body === '' ? '(none)' : fieldText(body, MAX_SAMPLE_CHARS));
  }
  if (job !== null && SAFE_JOB_ID.test(job) && acc.examples.length < MAX_EXAMPLE_JOBS && !acc.examples.includes(job)) {
    acc.examples.push(job);
  }
  acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
  acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
};

const toCell = (cellKey: string, detail: DiskGuardDetail, acc: Acc): DiskGuardCell => ({
  cellKey,
  detail,
  jobs: acc.jobs.size,
  days: acc.days.size,
  rows: acc.rows,
  freeGbMin: acc.freeGbMin,
  freeGbMax: acc.freeGbMax,
  examples: acc.examples,
  samples: acc.samples,
  firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
  lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
});

/**
 * Pure: fold one journal tail into the disk-gate cells. Only DISKGUARD
 * rows inside [nowMs - windowHours, nowMs] count; other event kinds,
 * out-of-window rows and malformed bodies are skipped. Bodies outside
 * the two pinned grammars accumulate into the unrecognized drift cell.
 */
export function foldDiskGuardEvents(text: string, nowMs: number, windowHours: number): DiskGuardFold {
  const since = nowMs - windowHours * 3_600_000;
  const fold: DiskGuardFold = { cells: [], malformedLines: 0 };
  const typed = new Map<Exclude<DiskGuardDetail, 'unrecognized'>, Acc>();
  const drift = newAcc();

  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m === null) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    const rest = m[3]!;
    // The writer's event kinds all open with an uppercase token; a
    // timestamped row that does not is corrupt journal content, the same
    // malformed accounting the sibling dispatch-events.log folds apply.
    if (!/^[A-Z]/.test(rest)) { fold.malformedLines += 1; continue; }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) { fold.malformedLines += 1; continue; }
    if (ms < since || ms > nowMs) continue;
    const parsed = parseRow(rest, ms);
    if (parsed === 'malformed') { fold.malformedLines += 1; continue; }
    if (parsed === null) continue;

    if (parsed.detail === 'unrecognized') {
      touch(drift, parsed.ms, null, null, parsed.body, true);
      continue;
    }

    let acc = typed.get(parsed.detail);
    if (acc === undefined) {
      acc = newAcc();
      typed.set(parsed.detail, acc);
    }
    touch(acc, parsed.ms, parsed.job, parsed.freeGb, parsed.body, false);
  }

  const cells: DiskGuardCell[] = [
    ...[...typed.entries()].map(([detail, acc]) => toCell(detail, detail, acc)),
    ...(drift.rows > 0 ? [toCell('fleet:unrecognized', 'unrecognized', drift)] : []),
  ].sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
  fold.cells = cells;
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/** The defer cell carries a job id per row: distinct jobs are its recurrence measure. */
const jobAttributed = (detail: DiskGuardDetail): boolean => detail === 'defer';

/**
 * Pure: cells whose recorded gate evidence reaches the recurring bars —
 * the defer cell needs enough distinct jobs across enough distinct UTC
 * days; the hard-stop cell and the drift cell need enough recorded rows
 * across the same day bar (they carry no reliable job attribution —
 * rows are their recurrence measure). Sorted by row count descending —
 * the most persistent gates first — then day count, then cell key.
 */
export function diskGuardCells(fold: DiskGuardFold): DiskGuardCell[] {
  return fold.cells
    .filter((cell) => jobAttributed(cell.detail)
      ? cell.jobs >= DISK_GUARD_MIN_JOBS && cell.days >= DISK_GUARD_MIN_DAYS
      : cell.rows >= DISK_GUARD_MIN_ROWS && cell.days >= DISK_GUARD_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/dispatchd.py\'s ev() writes each tick, a different stream from queue/dispatch-events.log (planner events), from metrics/jobs.jsonl (the metric() receipts) and from metrics/fleet-controller.jsonl (the per-tick controller ledger). Every tick dispatchd measures free space on the runs volume — statvfs, failing closed to 0.0 when the volume is unreadable — and derives two launch gates: disk_reuse_only below DISK_REUSE_ONLY_GB (env, default 100) and disk_hard_stop below DISK_HARD_STOP_GB (env, default 30). While hard_stop holds the candidate scan never runs — no launches at all, reaps still run — and the DISKGUARD hard_stop line records the measured free GB and configured threshold once per tick, unconditionally (pause and load-gate do not suppress it). Inside a tick that reaches the scan, a ready job whose kind prefix is not FIXUP/LAND/SALVAGE records one DISKGUARD defer line while reuse-only mode is active; its queue/run/<job>.diskguard marker suppresses repeats until the job launches and the marker is removed, so each row is one job\'s recorded deferral. The thresholds, REUSE_KINDS, the marker lifecycle, the statvfs read and the ev() call sites are pinned, Security-reviewed ops machinery in contrib/mac that agents never edit live; the configured reuse-only threshold also appears as diskguardReuseOnlyGb in the scheduled disk-maint.v1 reports and src/core/fleet/disk-gate.ts computes the same live reading.';

const PINNED_NOTE = ' contrib/mac/dispatchd.py is pinned dispatcher machinery: a fix there needs Security review and re-pin before install — prefer evidence-backed changes in this repository\'s src/ where the cause lives (the queue producers\' job kinds and hints, the ready-row writers, the disk-pressure and reclaim folds), and document pinned-side findings for the owner rather than working around them.';

const NO_CHANGE = 'If the window has rolled forward, the gate traced to a deliberate operator state (a maintenance window, a since-landed reclaim or threshold repair), this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: DiskGuardCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function rangeText(cell: DiskGuardCell): string {
  if (cell.freeGbMin === null || cell.freeGbMax === null) return '';
  return cell.freeGbMin === cell.freeGbMax
    ? ` The recorded free reading was ${cell.freeGbMin}G on every row.`
    : ` Recorded free readings ranged ${cell.freeGbMin}G to ${cell.freeGbMax}G.`;
}

function examplesText(cell: DiskGuardCell): string {
  return cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.join(', ')}.`;
}

function samplesText(cell: DiskGuardCell): string {
  return cell.samples.length === 0 ? '' : ` Recorded body sample(s): ${cell.samples.map((s) => `'${s}'`).join(', ')}.`;
}

/** What each detail means and where to hunt — keyed by detail. */
const DETAIL_TEXT: Record<Exclude<DiskGuardDetail, 'unrecognized'>, { what: string; meaning: string; hunt: string }> = {
  'hard-stop': {
    what: 'disk hard-stop launch suppression',
    meaning: 'free disk on the runs volume kept reading under the configured hard-stop threshold (DISK_HARD_STOP_GB, default 30 GB) often enough to re-fire the verdict across days — every tick in the stretch recorded "no launches", so the whole fleet stopped launching while reaps kept running',
    hunt: 'cross-reference the sibling disk evidence — queue/host-disk-samples.json and queue/disk-growth-history.json through diskBacklogItems\'s freeze-line fold, the disk-sweep journal diskSweepBacklogItems owns, and the scheduled disk-maint.v1 reports — to learn whether the readings are real exhaustion (reclaim work: disk-maint classes, worktree retirements, the protect-list boundaries) or a measurement problem: a recorded 0G is as much the statvfs-failure fail-closed sentinel as measured empty, and DISKGUARD_FREE_GB/DISKGUARD_TEST are test hooks that must never reach the production environment. Check whether the volume itself moved or filled with a class the protect-list now shields. Fix what lives here; a threshold that misfires on healthy operation is pinned-side evidence to report',
  },
  'defer': {
    what: 'disk reuse-only job deferrals',
    meaning: 'ready jobs kept being deferred because reuse-only mode was active and their kind prefix is not FIXUP/LAND/SALVAGE — each recorded row is one distinct job\'s deferral verdict, so recurring rows across days mean the fleet\'s ordinary launch supply keeps hitting the disk gate',
    hunt: 'first check whether the deferrals are real disk pressure — the same sibling disk evidence the hard-stop hunt names, plus whether free disk sits in the reuse-only band (below the configured threshold, default 100 GB, carried as diskguardReuseOnlyGb in disk-maint.v1 reports — ABOVE the 60 GB freeze line, so the disk trend folds can read fine while launches are already restricted). Then check the job side: the deferred ids\' kind prefixes against REUSE_KINDS — work that genuinely reuses a worktree but whose id does not match the FIXUP/LAND/SALVAGE convention is a this-repository fix (the kind naming or the reuse classification), while a threshold set wrong for the host\'s real operating point is pinned-side evidence to report',
  },
};

const DRIFT_TEXT = {
  what: 'unrecognized DISKGUARD rows',
  meaning: 'DISKGUARD rows keep landing outside the writer\'s two pinned body grammars — pinned-writer drift (a new emit shape, a reworded tail) or journal corruption the fold refuses to classify',
  hunt: 'read the recorded body samples and diff them against contrib/mac/dispatchd.py\'s two ev("DISKGUARD …") call sites — a new legitimate emit shape means the pinned grammar list in this feed (and any sibling reader of the journal) needs the new shape added deliberately, never guessed; corruption means the journal writer itself is suspect, which is pinned-side evidence to report',
};

function detailText(cell: DiskGuardCell): { what: string; meaning: string; hunt: string } {
  if (cell.detail === 'unrecognized') return DRIFT_TEXT;
  return DETAIL_TEXT[cell.detail];
}

function diskGuardPrompt(cell: DiskGuardCell, lowerBound: boolean): string {
  const text = detailText(cell);
  const recurring = cell.detail === 'defer'
    ? `${cell.jobs} distinct job(s) across ${cell.rows} row(s)`
    : `${cell.rows} recorded row(s)`;
  const drift = cell.detail === 'unrecognized'
    ? ' The recorded bodies sit outside the writer\'s pinned grammar — pinned-writer drift or journal corruption, never silently classified.'
    : '';
  return [
    `Phantom's dispatcher keeps recording disk-gate '${cell.detail}' verdicts — ${recurring} spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each row is dispatchd's own launch-gate verdict: ${text.meaning}.${drift}${seenText(cell)}${rangeText(cell)}${examplesText(cell)}${samplesText(cell)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring ${text.what} before changing anything: ${text.hunt}. Fix what lives here — the queue producers' job kinds and specs, the ready-row writers, the reclaim and disk-pressure evidence folds. ${PINNED_NOTE}`,
    '',
    `If the window has rolled forward, the gate traced to deliberate operator state, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const DETAIL_TITLE: Record<Exclude<DiskGuardDetail, 'unrecognized'>, string> = {
  'hard-stop': 'Disk hard-stop keeps suppressing all launches',
  'defer': 'Disk reuse-only mode keeps deferring ready jobs',
};

function diskGuardItem(cell: DiskGuardCell, repo: string, truncated: boolean): CloudBacklogItem {
  const title = (cell.detail === 'unrecognized'
    ? 'Unrecognized DISKGUARD rows keep landing in the dispatch journal'
    : DETAIL_TITLE[cell.detail]
  ).slice(0, MAX_TITLE_CHARS);
  return {
    id: `fleet-disk-guard-${sha(`disk-guard:${cell.cellKey}`)}`,
    title,
    prompt: diskGuardPrompt(cell, truncated),
    area: 'disk-guard',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring disk-gate
 * cells. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function diskGuardBacklogItems(opts: DiskGuardItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a relative or
    // empty env value is never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowHours = opts.windowHours ?? DISK_GUARD_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, DISK_GUARD_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, DISK_GUARD_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldDiskGuardEvents(tail.text, nowMs, windowHours);
    const cells = diskGuardCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? DISK_GUARD_MAX_ITEMS, DISK_GUARD_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => diskGuardItem(cell, repo, tail.truncated));
  } catch {
    return [];
  }
}
