/**
 * dispatchd.log degradation-line journal → self-improvement backlog items.
 *
 * contrib/mac/dispatchd.py's log() prints '<local-ts> <msg>' to the
 * daemon's stdout, which the launcher appends to <runs>/dispatchd.log.
 * Every per-tick failure path is wrapped in its own try/except so the
 * tick survives — and each handler's only trace is one log() line:
 *
 *   <ts> job_watchdog err <job> <ExceptionType>       (per-job watchdog sweep)
 *   <ts> batch reap err <job> <ExceptionType>         (bundle reap branch)
 *   <ts> metric finish err <job> <ExceptionType>      (finish-metric emit)
 *   <ts> autobackoff err <lane> <ExceptionType>       (per-lane ab_scan)
 *   <ts> authbackoff err <lane> <ExceptionType>       (per-lane ab_auth_scan)
 *   <ts> autopilot disk-level write failed <ExcType>  (.autopilot-disk-gate)
 *   <ts> fleet controller plan failed <ExcType>; freezing to floors
 *   <ts> fleet controller state write failed <ExcType> (queue/fleet-controller.json)
 *   <ts> backpressure write failed <ExcType>          (queue/backpressure.json)
 *   <ts> repo freshness snapshot unavailable          (queue/repo-freshness.json)
 *   <ts> restock budget exhausted or unavailable; launching existing ready claims
 *   <ts> disk maintenance unavailable: <helper>       (disk-growth.py / wt_closed_prune.py spawn)
 *   <ts> worktree maintenance budget exhausted; deferred
 *
 * Until now nothing folded these lines: postrun-backlog reads only the
 * POSTRUN_PR/postrun_pr vocabulary on the same file, process-snapshot-
 * backlog reads the queue/process-snapshot.json state file, ready-lock-
 * backlog reads dispatch-events.log's READY_LOCK_* events, and the
 * SLOW/TICK/tick-run telemetry feeds the tick-cost and fleet-tick-wall
 * reports — so a watchdog sweep, a finish-metric emit, a lane backoff
 * scan or a fleet-controller write that kept throwing every tick looked
 * like ordinary quiet ticks between the surviving event rows. Jobs kept
 * finishing without their outcome rows, lanes kept launching through
 * broken backoff state, and the controller kept freezing to floors —
 * all invisible to the improvement loop.
 *
 * dispatchdHealthBacklogItems folds the bounded dispatchd.log tail into
 * discoverBacklog. Cells key on the failure kind — plus the lane for
 * the two per-lane backoff scans, whose subject is stable — and emit at
 * the sibling recurring bars (DISPATCHD_HEALTH_MIN_ROWS adverse rows
 * across DISPATCHD_HEALTH_MIN_DAYS distinct UTC days inside the
 * 7-day window). Job-subject err lines aggregate per kind rather than
 * per job: the jobs are ephemeral, so recurrence across different jobs
 * is exactly the systemic signal.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. dispatchd.log is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. Missing, non-file or unreadable evidence yields no items.
 *  - The journal describes this install's dispatch machinery and
 *    carries no repository column, so items emit only when the
 *    backlog's repo name is the fleet's own.
 *  - Rows count only under the writer's contract: a parseable local
 *    '<YYYY-MM-DD HH:MM:SS>' stamp inside the window (read through
 *    localTimestamp, the same convention the postrun feed applies to
 *    this file), one of the thirteen pinned bodies above, a subject in
 *    the dispatchd identifier shape for the err lines, and a
 *    Python-identifier exception type where the writer records one.
 *    Malformed lines are skipped, never guessed; untimestamped stderr
 *    noise (tracebacks, the phase-budget SystemExit message) cannot be
 *    windowed and never counts.
 *  - Covered elsewhere, never re-counted: POSTRUN_PR outcomes and
 *    `postrun_pr err` spawn failures (postrun-backlog), PROCESS_SNAPSHOT
 *    fail-closed lines (process-snapshot-backlog via the state file),
 *    `ready.lock busy` lines (ready-lock-backlog via dispatch-events.log
 *    READY_LOCK_* events), and the SLOW/TICK/tick-run/REAP/SLOTS
 *    telemetry (tick-cost, fleet-tick-wall, launch-stall-read and the
 *    leader brief reports).
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Dedup is downstream: the item id hashes the cell key — never the
 *    counts or timestamps — so a refresh re-derives the same id while
 *    the degradation persists and a quiet window simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, recorded exception/helper text is
 *    scrubbed, flattened and capped, the writer is named as pinned ops
 *    code, and the brief keeps the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { localTimestamp } from '../fleet/runs-parked-queue.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells sort deterministically before the cap applies. */
export const DISPATCHD_HEALTH_MAX_ITEMS = 8;
const DISPATCHD_HEALTH_ITEM_HARD_MAX = 25;
/** The window every fold anchors on: the fleet's recurring-evidence week. */
export const DISPATCHD_HEALTH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on log timestamps, the sibling feeds' one-minute
 * tolerance for same-host clock drift: a row stamped further ahead
 * than the evaluation time is corrupt or replayed evidence and never
 * reaches a cell.
 */
export const DISPATCHD_HEALTH_FUTURE_SKEW_MS = 60_000;
/** Adverse rows one cell needs inside the window… */
export const DISPATCHD_HEALTH_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const DISPATCHD_HEALTH_MIN_DAYS = 2;
/**
 * Bounded tail for dispatchd.log — the same 8 MiB the postrun feed
 * reads this continuously-written journal at. Degradation lines are
 * rare next to the tick telemetry, so the window is normally covered
 * whole; truncation is stated as a lower bound when it is not.
 */
export const DISPATCHD_HEALTH_TAIL_BYTES = 8 * 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Distinct recorded detail strings quoted inside one prompt before the remainder is summarized. */
const PROMPT_DETAILS_MAX = 3;
/** The journal's path inside the fleet runs dir. */
const DISPATCHD_LOG_RELATIVE = 'dispatchd.log';
/** The repository name the machinery serves; the gate matches on it. */
const FLEET_REPO_NAME = 'phantom';
/** The repository name the gate matches: the last path segment, lowercased. */
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();

export type DispatchdHealthKind =
  | 'job-watchdog' | 'batch-reap' | 'metric-finish'
  | 'autobackoff' | 'authbackoff'
  | 'autopilot-disk-level' | 'fleet-controller-plan' | 'fleet-controller-state'
  | 'backpressure' | 'repo-freshness' | 'restock-budget'
  | 'disk-maintenance' | 'worktree-maintenance';

/** One validated degradation line inside the dispatchd.log tail. */
export interface DispatchdHealthRow {
  atMs: number;
  utcDay: string;
  kind: DispatchdHealthKind;
  /** Job id or lane name the writer recorded; null for subject-less kinds. */
  subject: string | null;
  /** Recorded exception type or helper name, scrubbed/flattened/capped; null when the row carries none. */
  detail: string | null;
}

// ---------------------------------------------------------------------------
// Kind table — the writer's pinned degradation vocabulary
// ---------------------------------------------------------------------------

type KindMatch =
  /** '<label> <subject> <ExceptionType>' — the five per-job/per-lane err handlers. */
  | { type: 'err'; label: string }
  /** '<prefix> <ExceptionType>' with an optional fixed writer suffix. */
  | { type: 'exc'; prefix: string; suffix?: string }
  /** The body must equal the writer's fixed line exactly. */
  | { type: 'exact'; text: string }
  /** '<prefix><free text>' — the disk-maintenance helper name. */
  | { type: 'prefix-detail'; prefix: string };

interface KindSpec {
  match: KindMatch;
  /**
   * 'job' cells aggregate across ephemeral job ids (recurrence across
   * jobs is the systemic signal); 'lane' cells key on the stable lane
   * name; null kinds have no subject.
   */
  subject: 'job' | 'lane' | null;
  /** Item title; '{lane}' expands to the cell's lane for lane-keyed kinds. */
  title: string;
  /** Prompt lead sentence. */
  lead: string;
  /** What one recorded row means, plus where the agent should look. */
  investigate: string;
}

const KINDS: Record<DispatchdHealthKind, KindSpec> = {
  'job-watchdog': {
    match: { type: 'err', label: 'job_watchdog err' },
    subject: 'job',
    title: 'dispatchd job watchdog keeps throwing across jobs',
    lead: 'dispatchd\'s per-job watchdog keeps throwing while sweeping running jobs',
    investigate: 'Each row is one job\'s watchdog pass raising inside job_watchdog() — the sweep that writes .rc timeout markers and escalates over-limit job leaders to SIGTERM then SIGKILL. Recurrence across many different jobs points at the sweep\'s shared reads — .line records, leader identities, the liveness/cwd inspection — not at any one job; the same job repeating means that job\'s record is the problem. Check whether jobs past their lane limit are actually being reaped (queue/run/<job>.rc and .timeout markers against metrics/jobs.jsonl finish rows), and which recorded exception type dominates.',
  },
  'batch-reap': {
    match: { type: 'err', label: 'batch reap err' },
    subject: 'job',
    title: 'dispatchd bundle reap keeps throwing across jobs',
    lead: 'dispatchd\'s bundle reap path keeps throwing on finished jobs',
    investigate: 'Each row is the batch-manifest reap branch raising for one job — reap_batch, job_usage or the bundle worktree retire inside the per-job try. Recurrence means finished bundle jobs are stranding mid-reap: the finish metric, the .keptlogged marker and the worktree retire may never land, so bundles look unpublished and their worktrees survive. Check queue/run/<job>.keptlogged and .postrun markers on the named jobs against metrics/jobs.jsonl finish events, and whether the exception type points at a shared helper (git-safe, lsof, logtail) rather than one bundle.',
  },
  'metric-finish': {
    match: { type: 'err', label: 'metric finish err' },
    subject: 'job',
    title: 'dispatchd finish-metric emission keeps throwing across jobs',
    lead: 'dispatchd\'s finish-metric emission keeps throwing on reaped jobs',
    investigate: 'Each row is the metric({"event":"finish",...}) call raising for one reaped job — the row that records wall_s, diff size, exit code and pool error into metrics/jobs.jsonl. Recurrence means finished jobs are completing without their outcome rows, and outcome learning, the CI baseline and router tuning all read that ledger — the fleet keeps dispatching on stale evidence. Check metrics/jobs.jsonl for finish rows missing across the window, which exception type dominates, and whether sibling metric() call sites (job start, launch) fail the same way.',
  },
  autobackoff: {
    match: { type: 'err', label: 'autobackoff err' },
    subject: 'lane',
    title: 'dispatchd autobackoff scan keeps throwing for lane \'{lane}\'',
    lead: 'dispatchd\'s auto-backoff scan keeps throwing',
    investigate: 'Each row is ab_scan(lane) raising — the per-tick sweep that reads dead jobs\' logs for provider backoff signatures and marks .autobackoff.seen. Recurrence for one lane means that lane\'s backoff bookkeeping is stuck: jobs that should back off keep launching, or the scan throws before it can record. Check the lane\'s .autobackoff.seen markers under queue/run, its failure rows in metrics/jobs.jsonl, and whether the exception type points at a shared read (logtail, glob, slots state) that sibling lanes survive.',
  },
  authbackoff: {
    match: { type: 'err', label: 'authbackoff err' },
    subject: 'lane',
    title: 'dispatchd auth-failure scan keeps throwing for lane \'{lane}\'',
    lead: 'dispatchd\'s auth-failure scan keeps throwing',
    investigate: 'Each row is ab_auth_scan(lane) raising — the per-tick sweep that classifies dead jobs\' logs into .authfail.seen verdicts (fail/work/skip). Recurrence for one lane means auth-failure evidence is not being recorded: credential-expired jobs keep reading as ordinary failures and the lane never learns to back off auth. Check the lane\'s .authfail.seen markers, its recent failure rows in metrics/jobs.jsonl, and whether the exception type points at a shared read sibling lanes survive.',
  },
  'autopilot-disk-level': {
    match: { type: 'exc', prefix: 'autopilot disk-level write failed' },
    subject: null,
    title: 'dispatchd autopilot disk-gate write keeps failing',
    lead: 'dispatchd\'s autopilot disk-gate write keeps failing every tick',
    investigate: 'Each row is the atomic .autopilot-disk-gate write raising — the DISK_GATE verdict (ok/halve/...) is computed but never persisted. The write is a tmp-file plus os.replace under the runs dir, so recurrence means the runs root or the gate path is failing every tick. Check disk space and permissions on the runs root, and note that PREV_DISK_GATE consumers keep reading last tick\'s stale verdict — a stuck \'halve\' or \'ok\' silently persists.',
  },
  'fleet-controller-plan': {
    match: { type: 'exc', prefix: 'fleet controller plan failed', suffix: '; freezing to floors' },
    subject: null,
    title: 'dispatchd fleet-controller plan keeps failing — lanes freeze to floors',
    lead: 'dispatchd\'s fleet-controller plan keeps failing — lanes freeze to floor targets',
    investigate: 'Each row is fc.plan(...) raising inside the controller phase; dispatchd catches it, freezes the plan to floors and continues the tick. The plan folds bus utilization, the shed level, lane quality and outcome quality into per-lane targets, so recurrence means the fleet has been launching at floor capacity — the conservative fail-closed path — while the error persists. The recorded exception type names the failing input; check metrics/fleet-controller.jsonl records and queue/fleet-controller.json state for which input degraded.',
  },
  'fleet-controller-state': {
    match: { type: 'exc', prefix: 'fleet controller state write failed' },
    subject: null,
    title: 'dispatchd fleet-controller state write keeps failing',
    lead: 'dispatchd\'s fleet-controller state write keeps failing every tick',
    investigate: 'Each row is fc.save_json(queue/fleet-controller.json) raising — FC_STATE (shed level, outcome-quality memory, quality receipts) never persists. The plan still applies for the tick, but every tick reloads the state fresh: hysteresis, outcome-quality memory and receipts reset each pass, so the controller can oscillate. Check queue/fleet-controller.json\'s mtime and the queue dir\'s writability; the backpressure write failing alongside points at a shared cause.',
  },
  backpressure: {
    match: { type: 'exc', prefix: 'backpressure write failed' },
    subject: null,
    title: 'dispatchd backpressure write keeps failing',
    lead: 'dispatchd\'s backpressure write keeps failing every tick',
    investigate: 'Each row is fc.save_json(queue/backpressure.json) raising — the per-tier capacity document the router reads never refreshes. A stale file means route selection keeps using last-good (or absent) tier capacity while the plan computes fresh values every tick. Check queue/backpressure.json\'s mtime and the queue dir\'s writability; fleet-controller.json writes failing in the same window share the cause.',
  },
  'repo-freshness': {
    match: { type: 'exact', text: 'repo freshness snapshot unavailable' },
    subject: null,
    title: 'dispatchd repo-freshness snapshot write keeps failing',
    lead: 'dispatchd\'s repo-freshness snapshot write keeps failing inside the reap loop',
    investigate: 'Each row is jsave(queue/repo-freshness.json) raising after freshness periods were observed — the write is computed but not persisted, so repo-freshness evidence resets every tick and work_market.advisory_targets jitters. Check queue/repo-freshness.json\'s mtime and whether sibling jsave calls (worktree-reap-candidates.json, fleet state files) fail in the same window — a queue-dir writability problem fails them together.',
  },
  'restock-budget': {
    match: { type: 'exact', text: 'restock budget exhausted or unavailable; launching existing ready claims' },
    subject: null,
    title: 'dispatchd restock budget keeps exhausting — the ready queue stops refilling',
    lead: 'dispatchd\'s restock gate keeps declining — the queue top-up is not running',
    investigate: 'Restock is what refills ready.tsv from the work market; recurring exhaustion means the fleet drains its queue without replacement — watch queue/ready.tsv depth and metrics/work-market.jsonl claim rates in the same window. The single line covers two causes: \'exhausted\' is the per-tick budget spent, \'unavailable\' is the restock helper missing or failing under the runs bin — the surrounding tick lines and the restock budget constant separate them.',
  },
  'disk-maintenance': {
    match: { type: 'prefix-detail', prefix: 'disk maintenance unavailable: ' },
    subject: null,
    title: 'dispatchd disk-maintenance spawn keeps failing',
    lead: 'dispatchd\'s disk-maintenance spawn keeps failing',
    investigate: 'Each row is spawn() raising for one maintenance helper — the recorded detail names which (disk-growth.py or wt_closed_prune.py). The helpers run detached every ten minutes appending to queue/disk-maintenance.log, so a spawn OSError means that helper never runs: disk growth and closed-worktree pruning silently stop. Check queue/disk-maintenance.log\'s freshness, the helper\'s presence under the runs bin (fleet/sync managed vs pinned), and whether both helpers fail together (spawn-wide resource exhaustion) or one (a missing file).',
  },
  'worktree-maintenance': {
    match: { type: 'exact', text: 'worktree maintenance budget exhausted; deferred' },
    subject: null,
    title: 'dispatchd worktree-reap phase keeps exhausting its budget',
    lead: 'dispatchd\'s worktree-reap phase keeps exhausting its per-tick budget',
    investigate: 'Each row is the worktree_reap phase hitting its WORKTREE_REAP_BUDGET_S deadline — reap_worktrees() deferred to a later tick. The phase scans *.base worktrees against closed/merged state; recurring exhaustion means the candidate set outgrew the budget and deferred reaps accumulate while disk usage climbs. Check queue/worktree-reap-candidates.json\'s size, the .worktree-reap.stamp cadence, and worktree/disk growth in fleet vitals — the usual fix narrows the candidate scan rather than raising the budget blindly.',
  },
};

// ---------------------------------------------------------------------------
// Parse — timestamped lines only, pinned bodies only
// ---------------------------------------------------------------------------

const LINE_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (.*)$/;
/** dispatchd's subject shape: job ids and lane names are both short identifiers. */
const SUBJECT_RE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?:\s+(.*))?$/s;
/** Python exception class names — type(e).__name__ is always an identifier. */
const EXC_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

function matchKind(body: string): { kind: DispatchdHealthKind; subject: string | null; detail: string | null } | null {
  for (const [kind, spec] of Object.entries(KINDS) as Array<[DispatchdHealthKind, KindSpec]>) {
    const m = spec.match;
    if (m.type === 'err') {
      if (!body.startsWith(`${m.label} `)) continue;
      const rest = body.slice(m.label.length + 1);
      const sm = SUBJECT_RE.exec(rest);
      if (sm === null || sm[2] === undefined || !EXC_RE.test(sm[2].trim())) continue;
      const subject = sm[1]!;
      if (spec.subject === 'job' || spec.subject === 'lane') {
        return { kind, subject, detail: sm[2].trim() };
      }
      continue;
    }
    if (m.type === 'exc') {
      if (!body.startsWith(`${m.prefix} `)) continue;
      let rest = body.slice(m.prefix.length + 1);
      if (m.suffix !== undefined) {
        if (!rest.endsWith(m.suffix)) continue;
        rest = rest.slice(0, rest.length - m.suffix.length);
      }
      if (!EXC_RE.test(rest)) continue;
      return { kind, subject: null, detail: rest };
    }
    if (m.type === 'exact') {
      if (body !== m.text) continue;
      return { kind, subject: null, detail: null };
    }
    // prefix-detail
    if (!body.startsWith(m.prefix)) continue;
    const detail = body.slice(m.prefix.length).trim();
    if (detail === '') continue;
    return { kind, subject: null, detail };
  }
  return null;
}

/**
 * Pure: parse dispatchd.log text into validated degradation rows. Only
 * lines whose timestamp parses and whose body matches one of the
 * writer's thirteen pinned degradation shapes survive; telemetry,
 * covered-elsewhere lines, untimestamped stderr noise and malformed
 * rows are dropped — they simply never become evidence.
 */
export function parseDispatchdHealthLog(text: string): DispatchdHealthRow[] {
  const rows: DispatchdHealthRow[] = [];
  for (const line of text.split('\n')) {
    const m = LINE_RE.exec(line.endsWith('\r') ? line.slice(0, -1) : line);
    if (m === null) continue;
    const stamp = localTimestamp(m[1]!);
    if (!Number.isFinite(stamp.ms)) continue;
    const hit = matchKind(m[2]!);
    if (hit === null) continue;
    rows.push({
      atMs: stamp.ms,
      utcDay: utcDayOf(stamp.ms),
      kind: hit.kind,
      subject: hit.subject,
      detail: hit.detail !== null && hit.detail.trim() !== '' ? fieldText(hit.detail) : null,
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the parsed rows
// ---------------------------------------------------------------------------

/** One recurring degradation cell inside the window. */
export interface DispatchdHealthCell {
  kind: DispatchdHealthKind;
  /** Lane name for lane-keyed kinds; null otherwise. */
  lane: string | null;
  /** Adverse rows recorded inside the window. */
  rows: number;
  /** Distinct UTC days the rows landed on. */
  days: Set<string>;
  firstMs: number;
  lastMs: number;
  /** Deduped bounded detail strings (exception types, helper names), for prompt evidence. */
  details: string[];
  /** Distinct job ids behind a job-subject cell. */
  jobs: Set<string>;
}

/** The fold's output: cells keyed 'kind' or 'kind:lane'. */
export interface DispatchdHealthFold {
  cells: Map<string, DispatchdHealthCell>;
}

const newCell = (kind: DispatchdHealthKind, lane: string | null): DispatchdHealthCell => ({
  kind, lane, rows: 0, days: new Set(),
  firstMs: Number.POSITIVE_INFINITY, lastMs: Number.NEGATIVE_INFINITY,
  details: [], jobs: new Set(),
});

/**
 * Pure: fold validated rows into per-kind (and per-lane for the backoff
 * scans) cells. Rows outside the window — before its start or past the
 * evaluation time plus the sibling feeds' future skew — contribute
 * nothing.
 */
export function foldDispatchdHealthRows(
  rows: readonly DispatchdHealthRow[],
  nowMs: number,
  windowMs: number = DISPATCHD_HEALTH_WINDOW_MS,
): DispatchdHealthFold {
  const fold: DispatchdHealthFold = { cells: new Map() };
  const windowStart = nowMs - windowMs;
  const until = nowMs + DISPATCHD_HEALTH_FUTURE_SKEW_MS;
  for (const row of rows) {
    if (row.atMs < windowStart || row.atMs > until) continue;
    const spec = KINDS[row.kind];
    const lane = spec.subject === 'lane' ? row.subject : null;
    const key = lane === null ? row.kind : `${row.kind}:${lane}`;
    let cell = fold.cells.get(key);
    if (cell === undefined) {
      cell = newCell(row.kind, lane);
      fold.cells.set(key, cell);
    }
    cell.rows += 1;
    cell.days.add(row.utcDay);
    cell.firstMs = Math.min(cell.firstMs, row.atMs);
    cell.lastMs = Math.max(cell.lastMs, row.atMs);
    if (spec.subject === 'job' && row.subject !== null) cell.jobs.add(row.subject);
    if (row.detail !== null) {
      const text = fieldText(row.detail);
      if (text !== '' && !cell.details.includes(text) && cell.details.length < PROMPT_DETAILS_MAX) {
        cell.details.push(text);
      }
    }
  }
  return fold;
}

/** Cells meeting the recurring bars, sorted by recorded rows then key — deterministic across refreshes. */
export function dispatchdHealthCells(fold: DispatchdHealthFold): DispatchdHealthCell[] {
  return [...fold.cells.values()]
    .filter((cell) => cell.rows >= DISPATCHD_HEALTH_MIN_ROWS && cell.days.size >= DISPATCHD_HEALTH_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || cellKey(a).localeCompare(cellKey(b)));
}

function cellKey(cell: DispatchdHealthCell): string {
  return cell.lane === null ? cell.kind : `${cell.kind}:${cell.lane}`;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatchd.log under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): every line is `<local-ts> <msg>` from contrib/mac/dispatchd.py\'s log() — the pinned ops-side dispatcher whose reviewed source lives in this repository. The folded vocabulary is the tick\'s own failure surface: exception handlers around the per-job sweeps (job_watchdog, batch reap, metric finish), the per-lane backoff scans (autobackoff, authbackoff), the fleet-controller and backpressure state writes, and the availability/budget checks (repo freshness, restock, disk and worktree maintenance). Sibling feeds own the rest of the journal — POSTRUN_PR outcomes and `postrun_pr err` spawn failures fold in the post-run backlog, PROCESS_SNAPSHOT fail-closed lines in the process-snapshot backlog via the state file, `ready.lock busy` lines in the ready-lock backlog via dispatch-events.log, and the SLOW/TICK/tick-run/REAP/SLOTS telemetry feeds the tick-cost and fleet-tick-wall reports — so this feed never re-counts them.';

const NO_CHANGE = 'If the window has rolled forward, the failure was transient and already fixed, the cause is pinned/host-side machinery (a missing helper under the runs bin, host disk or permissions), or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const WINDOW_DAYS = Math.round(DISPATCHD_HEALTH_WINDOW_MS / 86_400_000);
const daySpan = (first: number, last: number): number =>
  Math.max(1, Math.round((last - first) / 86_400_000));

const truncationNote = (truncated: boolean): string =>
  truncated ? ' The dispatchd.log tail was truncated at the bounded read, so these counts cover only the retained bytes — treat every tally as a lower bound.' : '';

const spanText = (cell: DispatchdHealthCell): string =>
  `first ${new Date(cell.firstMs).toISOString()}, last ${new Date(cell.lastMs).toISOString()}`;

const detailsText = (cell: DispatchdHealthCell): string =>
  cell.details.length === 0
    ? ''
    : ` Recorded detail(s): ${cell.details.map((d) => `'${d}'`).join(', ')}.`;

function cellPrompt(cell: DispatchdHealthCell, truncated: boolean): string {
  const spec = KINDS[cell.kind];
  const laneText = cell.lane === null ? '' : ` for lane '${cell.lane}'`;
  const jobsText = spec.subject === 'job' ? `, spanning ${cell.jobs.size} distinct job(s)` : '';
  return [
    `${spec.lead}${laneText}.`,
    '',
    `Inside the ${WINDOW_DAYS}-day dispatchd.log window the ledger recorded ${cell.rows} degradation row(s) of this kind across ${cell.days.size} distinct UTC day(s) (${daySpan(cell.firstMs, cell.lastMs)}-day span, ${spanText(cell)})${jobsText}.${detailsText(cell)}${truncationNote(truncated)}`,
    '',
    EVIDENCE,
    '',
    spec.investigate,
    '',
    `If the window has rolled forward, the failure was transient and already fixed, the cause is pinned/host-side machinery an agent cannot change, or the evidence does not reproduce — report no-change and name it. ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(cell: DispatchdHealthCell, repo: string, truncated: boolean): CloudBacklogItem {
  const spec = KINDS[cell.kind];
  const key = cellKey(cell);
  const slug = key.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const hash = createHash('sha256').update(`dispatchd-health:${key}:${repo.trim().toLowerCase()}`).digest('hex').slice(0, 16);
  return {
    id: `dispatchd-health-${slug}-${hash}`,
    title: spec.title.replaceAll('{lane}', cell.lane ?? '').slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell, truncated),
    area: 'dispatchd-health',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface DispatchdHealthItemsOptions {
  /** Backlog target in owner/name form; the journal describes the fleet repo only. */
  repo: string;
  /** Log override (default: <runsDir>/dispatchd.log). */
  logPath?: string;
  /** Runs dir for the log default; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default DISPATCHD_HEALTH_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/**
 * Backlog items for the dispatchd degradation journal's recurring
 * cells, in deterministic order. Total: any read or fold failure
 * yields no items rather than throwing into discovery.
 */
export async function dispatchdHealthBacklogItems(opts: DispatchdHealthItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const logPath = opts.logPath ?? join(runsDir, DISPATCHD_LOG_RELATIVE);
    const tail = await readLedgerTail(logPath, DISPATCHD_HEALTH_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const fold = foldDispatchdHealthRows(parseDispatchdHealthLog(tail.text), nowMs);
    const cells = dispatchdHealthCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? DISPATCHD_HEALTH_MAX_ITEMS, DISPATCHD_HEALTH_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => cellItem(cell, repo, tail.truncated));
  } catch {
    return [];
  }
}
