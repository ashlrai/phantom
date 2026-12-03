/**
 * dispatchd tick telemetry recurring evidence → self-improvement backlog items.
 *
 * Every dispatchd invocation is one tick of contrib/mac/dispatchd.py — the
 * pinned ops-side dispatcher whose reviewed source lives in this repository
 * (source changes need Security review and re-pin before install). Each run
 * appends its cost telemetry to the daemon log (<runs>/dispatchd.log)
 * through the same log() path every other line takes, in three families:
 *
 *   <local-ts> tick run={<lane>:<count>,...} q=<int> launched=<int>
 *              reap=<int> pause=<True|False> wall=<int>s
 *   <local-ts> SLOW <name> <int>s
 *   <local-ts> SLOW <name> interrupted (budget <float>s), group killed
 *   <local-ts> TICK total_s=<float> <phase>_s=<float> ... slowest=<phase>
 *              expired=<none|<phase>[,<phase>...]>
 *
 * The `tick run=` line is written at the end of the main flow — a tick
 * that dies earlier never reaches it, which is exactly what the TICK
 * summary's expired= field records. _phase_timeout (the per-phase
 * monotonic deadline armed by each tick_phase call) appends the running
 * phase to _EXPIRED and then raises: worktree_reap raises
 * MaintenanceDeadline, which the reap block catches and defers ("worktree
 * maintenance budget exhausted; deferred"), while every other phase
 * raises SystemExit — the whole tick aborts mid-phase, status.json is
 * never written, queued launches wait for the next invocation, and the
 * only trace is the atexit TICK line itself. The host-integration
 * candidate variant (contrib/mac/host-integration/dispatchd.candidate.py)
 * spells its kill line `SLOW <name> timeout <int>s, group killed` instead
 * of `interrupted (budget <float>s)`; both spellings fold as kills.
 *
 * SLOW lines come only from _run — the subprocess wrapper every
 * dispatchd child process goes through. A call over five seconds logs
 * `SLOW <name> <secs>s` where <name> is the basename of the script or
 * binary (git, gh, phm, restock.sh, git-safe-env.sh, use-it-all.py, …);
 * a call that crosses its own timeout budget logs the kill variant and
 * the caller sees the exception. The tick-phase budgets themselves are
 * the dispatcher's contract (setup 10s, budget_read 25s, liveness 25s,
 * queue_parse 10s, launch 30s, worktree_reap WORKTREE_REAP_BUDGET_S,
 * …); expired= is the only place a budget overrun is recorded.
 *
 * Until now the telemetry's only readers were reports someone had to
 * run: `phm fleet tick-cost`, `phm fleet tick-wall` and
 * `phm fleet tick-profile` each scan the same journal for bounded
 * windows and print percentiles — tickWallP95 also rides the leader
 * compact brief — but no reader folded recurring evidence into work.
 * dispatchd-health-backlog owns the log() failure lines on the same
 * file and explicitly leaves SLOW/TICK to the reports; a phase that
 * kept aborting ticks, a subprocess class that kept blowing its budget,
 * or a tick wall that kept trending up looked like ordinary quiet
 * ticks. dispatchdTickBacklogItems folds the bounded dispatchd.log tail
 * into discoverBacklog:
 *
 *  - 'phase-expired' per phase: TICK expired= entries naming a phase
 *    other than worktree_reap, recurring across ticks — each is a whole
 *    dispatch cycle aborted at that phase's monotonic budget.
 *  - 'maintenance-deferred' for worktree_reap: the designed yield —
 *    recurring deferrals mean the reap cannot finish inside its budget
 *    and worktrees accumulate against disk pressure instead.
 *  - 'slow-call' per subprocess name: SLOW completed (>5s) plus
 *    SLOW killed (timeout budget crossed) rows recurring — the call
 *    class is the tick's bottleneck evidence.
 *  - 'wall-trend' globally: the median wall of `tick run=` lines in
 *    the samples' recent half at least WALL_TREND_MIN_RATIO times the
 *    earlier half's median plus WALL_TREND_MIN_DELTA_S seconds —
 *    ticks completing but slowing, with queue depth quoted as the
 *    honest alternative explanation.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. dispatchd.log is read through readLedgerTail's bounded
 *    no-follow tail; nothing is written and no network is touched.
 *    Missing, non-file or unreadable evidence yields no items; a
 *    truncated tail is stated as a lower bound.
 *  - Rows count only under the writers' pinned grammars: the local
 *    timestamp must parse, the tick/SLOW/TICK shapes must match the
 *    dispatchd.py (or candidate kill spelling) contracts, call names
 *    and phase names must sit inside their bounded identifier shapes,
 *    and the recorded seconds must be finite numbers. Malformed lines
 *    are skipped, never guessed; lines outside the three families —
 *    including POSTRUN_PR outcomes, which postrun-backlog owns — are
 *    not this feed's evidence.
 *  - Recurring means recorded across distinct UTC days: every cell
 *    emits only at DISPATCHD_TICK_MIN_ROWS rows across
 *    DISPATCHD_TICK_MIN_DAYS distinct UTC days inside the 168-hour
 *    window, so one bad afternoon never queues a session. The
 *    wall-trend cell adds its own sample floor per half-window.
 *  - Fleet machinery only: dispatchd.log describes this install's
 *    dispatch machinery and carries no repository column, so items
 *    emit only when the backlog target's repository name is 'phantom'
 *    — the same last-segment rule the sibling fleet-evidence sources
 *    apply.
 *  - Dedup is downstream: the item id hashes the cell identity (cell
 *    kind + key — never counts or timestamps), so a refresh re-derives
 *    the same id and a recovered cell simply stops re-adding.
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
export const DISPATCHD_TICK_MAX_ITEMS = 8;
const DISPATCHD_TICK_ITEM_HARD_MAX = 25;
/** The window every fold anchors on: the fleet's recurring-evidence week. */
export const DISPATCHD_TICK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on log timestamps, the sibling feeds' one-minute
 * tolerance for same-host clock drift: a row stamped further ahead
 * than the evaluation time is corrupt or replayed evidence and never
 * reaches a cell.
 */
export const DISPATCHD_TICK_FUTURE_SKEW_MS = 60_000;
/** Adverse rows one recurring cell needs inside the window… */
export const DISPATCHD_TICK_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const DISPATCHD_TICK_MIN_DAYS = 2;
/**
 * Bounded tail for dispatchd.log — the same 8 MiB the postrun and
 * dispatchd-health folds use; the daemon writes tick lines continuously
 * so the tail is wider than a quiet journal's, and truncation is stated
 * as a lower bound when it is not.
 */
export const DISPATCHD_TICK_TAIL_BYTES = 8 * 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** The journal's path inside the fleet runs dir. */
const DISPATCHD_LOG_RELATIVE = 'dispatchd.log';
/** The repository name the machinery serves; the gate matches on it. */
const FLEET_REPO_NAME = 'phantom';
/** The repository name both vocabularies record: the last path segment, lowercased. */
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();

/**
 * The worktree-reap phase's expiry is the writer's designed yield —
 * MaintenanceDeadline is caught and the tick continues — so it folds
 * as its own 'maintenance-deferred' cell instead of 'phase-expired'.
 * Every other expired phase raises SystemExit and aborts the tick.
 */
const DEFER_PHASE = 'worktree_reap';

/** Wall-trend bars: each half of the window needs this many tick samples… */
export const WALL_TREND_MIN_HALF_SAMPLES = 6;
/** …the recent half's median wall must reach this multiple of the earlier half's… */
export const WALL_TREND_MIN_RATIO = 2;
/** …and exceed it by at least this many seconds, so trivial ticks trending up from 0s never emit. */
export const WALL_TREND_MIN_DELTA_S = 10;
/** The late half must span this many distinct UTC days — a slowdown that lasts hours is not a trend. */
const WALL_TREND_MIN_LATE_DAYS = 2;

/** SLOW call names are basenames the writer records (git, gh, restock.sh, …). */
const SLOW_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
/** Phase names are the writer's tick_phase identifiers (setup, budget_read, …). */
const PHASE_RE = /^[a-z0-9_]{1,64}$/;

const LINE_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (.*)$/;
/** `tick run=<json> q=<n> launched=<n> reap=<n> pause=<bool> wall=<n>s` — the completed-tick line. */
const TICK_LINE_RE = /^tick run=.* q=(\d+) launched=\d+ reap=\d+ pause=(?:True|False) wall=(\d+(?:\.\d+)?)s$/;
/** `TICK total_s=<f> <phase>_s=<f> ... slowest=<phase> expired=<none|csv>` — the atexit phase summary. */
const TICK_SUMMARY_RE = /^TICK total_s=\d+(?:\.\d+)?(?:\s+[a-z0-9_]+_s=\d+(?:\.\d+)?)*\s+slowest=[a-z0-9_]+\s+expired=(\S+)$/;
/** `SLOW <name> interrupted (budget <f>s), group killed` — the live dispatcher's kill line. */
const SLOW_KILLED_RE = /^SLOW (\S+) interrupted \(budget (\d+(?:\.\d+)?)s\), group killed$/;
/** `SLOW <name> timeout <n>s, group killed` — the host-integration candidate's kill spelling. */
const SLOW_KILLED_CANDIDATE_RE = /^SLOW (\S+) timeout (\d+(?:\.\d+)?)s, group killed$/;
/** `SLOW <name> <n>s` — a completed subprocess call over the writer's five-second bar. */
const SLOW_CALL_RE = /^SLOW (\S+) (\d+(?:\.\d+)?)s$/;

export type TickTelemetryEvent =
  | { kind: 'tick'; atMs: number; utcDay: string; wallSecs: number; queueDepth: number }
  | { kind: 'slow'; atMs: number; utcDay: string; name: string; secs: number; killed: boolean }
  | { kind: 'expired'; atMs: number; utcDay: string; phase: string };

export interface DispatchdTickItemsOptions {
  /** Backlog target in owner/name form; the journal describes the fleet repo only. */
  repo: string;
  /** Log override (default: <runsDir>/dispatchd.log). */
  logPath?: string;
  /** Runs dir for the log default; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default DISPATCHD_TICK_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const validName = (raw: string): string | null => {
  const name = fieldText(raw);
  return SLOW_NAME_RE.test(name) ? name : null;
};

/**
 * Pure: parse dispatchd.log text into validated tick-telemetry events.
 * Only the three documented families survive — the completed-tick wall
 * line, the SLOW call lines (completed and both kill spellings) and the
 * TICK phase summary's expired= entries. Everything else, including
 * lines from sibling feeds' vocabularies, is ignored: it is simply not
 * this feed's evidence.
 */
export function parseDispatchdTickLog(text: string): TickTelemetryEvent[] {
  const events: TickTelemetryEvent[] = [];
  for (const line of text.split('\n')) {
    const m = LINE_RE.exec(line.endsWith('\r') ? line.slice(0, -1) : line);
    if (m === null) continue;
    const stamp = localTimestamp(m[1]!);
    if (!Number.isFinite(stamp.ms)) continue;
    const atMs = stamp.ms;
    const utcDay = utcDayOf(atMs);
    const body = m[2]!;

    const tick = TICK_LINE_RE.exec(body);
    if (tick !== null) {
      const wallSecs = Number(tick[2]);
      const queueDepth = Number(tick[1]);
      if (Number.isFinite(wallSecs) && Number.isSafeInteger(queueDepth)) {
        events.push({ kind: 'tick', atMs, utcDay, wallSecs, queueDepth });
      }
      continue;
    }

    const summary = TICK_SUMMARY_RE.exec(body);
    if (summary !== null) {
      const expired = summary[1]!;
      if (expired === 'none') continue;
      for (const phase of expired.split(',')) {
        if (PHASE_RE.test(phase)) events.push({ kind: 'expired', atMs, utcDay, phase });
      }
      continue;
    }

    const killed = SLOW_KILLED_RE.exec(body) ?? SLOW_KILLED_CANDIDATE_RE.exec(body);
    if (killed !== null) {
      const name = validName(killed[1]!);
      const secs = Number(killed[2]);
      if (name !== null && Number.isFinite(secs)) {
        events.push({ kind: 'slow', atMs, utcDay, name, secs, killed: true });
      }
      continue;
    }

    const slow = SLOW_CALL_RE.exec(body);
    if (slow !== null) {
      const name = validName(slow[1]!);
      const secs = Number(slow[2]);
      if (name !== null && Number.isFinite(secs)) {
        events.push({ kind: 'slow', atMs, utcDay, name, secs, killed: false });
      }
    }
  }
  return events;
}

/** One recurring cell's evidence track inside the window. */
interface CellTrack {
  rows: number;
  days: Set<string>;
  firstMs: number;
  lastMs: number;
}

const newTrack = (): CellTrack => ({
  rows: 0,
  days: new Set(),
  firstMs: Number.POSITIVE_INFINITY,
  lastMs: Number.NEGATIVE_INFINITY,
});

function trackRow(track: CellTrack, atMs: number, utcDay: string): void {
  track.rows += 1;
  track.days.add(utcDay);
  track.firstMs = Math.min(track.firstMs, atMs);
  track.lastMs = Math.max(track.lastMs, atMs);
}

/** Per-call-name track: completed-vs-killed split plus the recorded extremes. */
interface SlowTrack extends CellTrack {
  slow: number;
  killed: number;
  maxSecs: number;
}

const newSlowTrack = (): SlowTrack => ({ ...newTrack(), slow: 0, killed: 0, maxSecs: 0 });

/** One completed tick's wall sample, kept for the wall-trend cell and prompt context. */
interface WallSample {
  atMs: number;
  utcDay: string;
  wallSecs: number;
  queueDepth: number;
}

/** The fold's output: per-phase expiry tracks, per-name slow tracks, tick wall samples. */
export interface DispatchdTickFold {
  /** phase → expired= occurrences (worktree_reap included; it emits as its own cell). */
  expiredPhases: Map<string, CellTrack>;
  /** subprocess basename → completed/killed SLOW rows. */
  slowCalls: Map<string, SlowTrack>;
  /** `tick run=` wall samples inside the window. */
  walls: WallSample[];
}

const newFold = (): DispatchdTickFold => ({
  expiredPhases: new Map(),
  slowCalls: new Map(),
  walls: [],
});

const phaseTrack = (fold: DispatchdTickFold, phase: string): CellTrack => {
  let track = fold.expiredPhases.get(phase);
  if (track === undefined) {
    track = newTrack();
    fold.expiredPhases.set(phase, track);
  }
  return track;
};

const slowTrack = (fold: DispatchdTickFold, name: string): SlowTrack => {
  let track = fold.slowCalls.get(name);
  if (track === undefined) {
    track = newSlowTrack();
    fold.slowCalls.set(name, track);
  }
  return track;
};

/**
 * Pure: fold validated events into the adverse cells. Events outside
 * the window — before its start or past the evaluation time plus the
 * sibling feeds' future skew — contribute nothing.
 */
export function foldDispatchdTickEvents(
  events: readonly TickTelemetryEvent[],
  nowMs: number,
  windowMs: number = DISPATCHD_TICK_WINDOW_MS,
): DispatchdTickFold {
  const fold = newFold();
  const windowStart = nowMs - windowMs;
  const until = nowMs + DISPATCHD_TICK_FUTURE_SKEW_MS;
  for (const event of events) {
    if (event.atMs < windowStart || event.atMs > until) continue;
    switch (event.kind) {
      case 'tick':
        fold.walls.push({ atMs: event.atMs, utcDay: event.utcDay, wallSecs: event.wallSecs, queueDepth: event.queueDepth });
        break;
      case 'slow': {
        const track = slowTrack(fold, event.name);
        trackRow(track, event.atMs, event.utcDay);
        if (event.killed) track.killed += 1;
        else track.slow += 1;
        track.maxSecs = Math.max(track.maxSecs, event.secs);
        break;
      }
      case 'expired':
        trackRow(phaseTrack(fold, event.phase), event.atMs, event.utcDay);
        break;
    }
  }
  return fold;
}

const WINDOW_DAYS = Math.round(DISPATCHD_TICK_WINDOW_MS / 86_400_000);
const daySpan = (first: number, last: number): number =>
  Math.max(1, Math.round((last - first) / 86_400_000));

const NO_CHANGE = 'If the window has rolled forward, the phase budgets were raised or the workload shrank since, or the cause is owner-only (host hardware, a protected gate or sandbox profile, billing) — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is dispatchd.log under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): the `<local-ts> <msg>` lines contrib/mac/dispatchd.py\'s log() appends — the pinned ops-side dispatcher whose reviewed source lives in this repository (source changes need Security review and re-pin before install). The folded families are the tick\'s own cost telemetry: `tick run=… wall=Ns` completed-tick lines, `SLOW <name> Ns` / `SLOW <name> interrupted (budget Ns), group killed` subprocess lines from _run (the host-integration candidate spells the kill `timeout Ns, group killed`; both fold), and `TICK total_s=… expired=<phases>` atexit phase summaries. The same journal\'s failure lines fold in dispatchd-health-backlog and its POSTRUN_PR outcomes in postrun-backlog; `phm fleet tick-cost`, `phm fleet tick-wall` and `phm fleet tick-profile` read the same telemetry as point-in-time reports — until now no reader folded recurring tick cost into work.';

const truncationNote = (truncated: boolean): string =>
  truncated ? ' The dispatchd.log tail was truncated, so these counts cover only the retained bytes — treat every tally as a lower bound.' : '';

const spanText = (track: CellTrack): string =>
  `first ${new Date(track.firstMs).toISOString()}, last ${new Date(track.lastMs).toISOString()}`;

const meetsBar = (track: CellTrack): boolean =>
  track.rows >= DISPATCHD_TICK_MIN_ROWS && track.days.size >= DISPATCHD_TICK_MIN_DAYS;

/** Cells sorted by recorded rows then key — deterministic across refreshes. */
function sortedCells<V extends CellTrack>(map: Map<string, V>): Array<{ key: string; track: V }> {
  return [...map.entries()]
    .map(([key, track]) => ({ key, track }))
    .sort((a, b) => b.track.rows - a.track.rows || a.key.localeCompare(b.key));
}

const median = (values: number[]): number => {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : sorted[mid - 1]! / 2 + sorted[mid]! / 2;
};

/**
 * The wall-trend verdict: the samples' own span midpoint splits them —
 * anchoring on the recorded ticks rather than the nominal window keeps
 * a truncated tail honest — and the recent half's median wall must be
 * at least WALL_TREND_MIN_RATIO times the earlier half's AND exceed it
 * by WALL_TREND_MIN_DELTA_S seconds, with each half holding
 * WALL_TREND_MIN_HALF_SAMPLES ticks and the late half spanning
 * WALL_TREND_MIN_LATE_DAYS distinct UTC days. Returns the quotable
 * stats or null when the evidence does not reproduce.
 */
export interface WallTrend {
  earlyMedian: number;
  lateMedian: number;
  earlySamples: number;
  lateSamples: number;
  lateDays: number;
  maxWall: number;
  earlyQueueMedian: number;
  lateQueueMedian: number;
}

export function wallTrend(fold: DispatchdTickFold): WallTrend | null {
  const walls = fold.walls;
  if (walls.length < WALL_TREND_MIN_HALF_SAMPLES * 2) return null;
  const times = walls.map((w) => w.atMs);
  const sampleStart = Math.min(...times);
  const sampleEnd = Math.max(...times);
  // Anchor the split on the samples' own span so a truncated tail still
  // compares like with like; the caller's window only gated membership.
  const mid = sampleStart + (sampleEnd - sampleStart) / 2;
  const early = walls.filter((w) => w.atMs < mid);
  const late = walls.filter((w) => w.atMs >= mid);
  if (early.length < WALL_TREND_MIN_HALF_SAMPLES || late.length < WALL_TREND_MIN_HALF_SAMPLES) return null;
  const lateDays = new Set(late.map((w) => w.utcDay));
  if (lateDays.size < WALL_TREND_MIN_LATE_DAYS) return null;
  const earlyMedianWall = median(early.map((w) => w.wallSecs));
  const lateMedianWall = median(late.map((w) => w.wallSecs));
  if (!Number.isFinite(earlyMedianWall) || !Number.isFinite(lateMedianWall)) return null;
  if (!(lateMedianWall >= earlyMedianWall * WALL_TREND_MIN_RATIO)) return null;
  if (!(lateMedianWall - earlyMedianWall >= WALL_TREND_MIN_DELTA_S)) return null;
  return {
    earlyMedian: earlyMedianWall,
    lateMedian: lateMedianWall,
    earlySamples: early.length,
    lateSamples: late.length,
    lateDays: lateDays.size,
    maxWall: Math.max(...walls.map((w) => w.wallSecs)),
    earlyQueueMedian: median(early.map((w) => w.queueDepth)),
    lateQueueMedian: median(late.map((w) => w.queueDepth)),
  };
}

function phaseExpiredPrompt(phase: string, track: CellTrack, truncated: boolean): string {
  return [
    `dispatchd ticks keep aborting inside the '${phase}' phase — the phase's monotonic budget is being exceeded and SystemExit kills the whole tick.`,
    '',
    `Inside the ${WINDOW_DAYS}-day dispatchd.log window the ledger recorded ${track.rows} TICK expired= entr${track.rows === 1 ? 'y' : 'ies'} naming '${phase}' across ${track.days.size} distinct UTC day(s) (${daySpan(track.firstMs, track.lastMs)}-day span, ${spanText(track)}).${truncationNote(truncated)}`,
    '',
    EVIDENCE,
    '',
    `Each entry is one tick that hit the '${phase}' phase deadline (the seconds argument of its tick_phase call in contrib/mac/dispatchd.py): _phase_timeout records the phase and raises SystemExit, so the tick dies mid-phase — the 'tick run=' wall line is never written, queue/status.json keeps its previous last_tick, and whatever the phase had not finished (launches, reaps, status write) waits for the next invocation. Aborted ticks also starve the phases after '${phase}' entirely. Find what inside the phase exceeds its budget — the TICK line's per-phase <name>_s= values show where the seconds went, and SLOW lines name the subprocess calls over five seconds — then either make the phase's work cheaper or raise its budget through the review path (contrib/mac/dispatchd.py is pinned ops machinery; live install needs Security review and re-pin). If the phase budgets were raised or the workload shrank since — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function maintenanceDeferredPrompt(track: CellTrack, truncated: boolean): string {
  return [
    `dispatchd's worktree maintenance keeps missing its tick budget — the reap defers every time it runs.`,
    '',
    `Inside the ${WINDOW_DAYS}-day dispatchd.log window the ledger recorded ${track.rows} TICK expired= entr${track.rows === 1 ? 'y' : 'ies'} naming 'worktree_reap' across ${track.days.size} distinct UTC day(s) (${daySpan(track.firstMs, track.lastMs)}-day span, ${spanText(track)}).${truncationNote(truncated)}`,
    '',
    EVIDENCE,
    '',
    `worktree_reap is the writer's one designed yield: its deadline raises MaintenanceDeadline, which the reap block catches and logs as 'worktree maintenance budget exhausted; deferred' — the tick survives and continues. Recurring deferrals mean reap_worktrees() cannot finish inside WORKTREE_REAP_BUDGET_S (15s default, gate_limit-tunable) often enough to keep up: finished-job worktrees accumulate, disk pressure climbs (the disk-guard and worktree-retire feeds own those symptoms), and each deferred pass re-scans the same backlog next tick. Check the worktree count and age distribution under the runs dir, whether reap is thrashing on a few large worktrees, and whether the budget or the per-worktree cost is the binding constraint. If maintenance has caught up since — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function slowCallPrompt(name: string, track: SlowTrack, truncated: boolean): string {
  const killText = track.killed > 0
    ? `, including ${track.killed} call(s) killed at their timeout budget`
    : '';
  return [
    `dispatchd subprocess '${name}' keeps exceeding its speed bar — ${track.slow} completed call(s) over five seconds${killText} inside the window.`,
    '',
    `Inside the ${WINDOW_DAYS}-day dispatchd.log window the ledger recorded ${track.rows} SLOW row(s) for '${name}' across ${track.days.size} distinct UTC day(s) (${daySpan(track.firstMs, track.lastMs)}-day span, ${spanText(track)}): ${track.slow} completed over 5s, ${track.killed} killed at budget, slowest recorded ${track.maxSecs}s.${truncationNote(truncated)}`,
    '',
    EVIDENCE,
    '',
    `Every _run subprocess in contrib/mac/dispatchd.py logs SLOW when it exceeds five seconds, and the kill variant means it crossed its own timeout and the caller saw the exception — the name is the basename of the script or binary, so '${name}' aggregates every dispatchd call of that class (git covers diff/ls-files/fetch alike). Recurrence across days means the call class is a standing tick cost, not one unlucky job: correlate the SLOW timestamps with the TICK lines' per-phase seconds to see which phase absorbs the time, and check whether the slowness is host-level (disk, network, gh rate limits) or call-specific (a fetch that grew, a scan that lost its bound). If '${name}' calls have stayed under the bar since — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function wallTrendPrompt(trend: WallTrend, truncated: boolean): string {
  const queueNote = trend.lateQueueMedian > trend.earlyQueueMedian
    ? ` Queue depth also grew (median q ${trend.earlyQueueMedian} → ${trend.lateQueueMedian}), so part of the slowdown may be honest load rather than decay.`
    : '';
  const move = trend.earlyMedian >= 1
    ? `${(trend.lateMedian / trend.earlyMedian).toFixed(1)}×`
    : 'from a sub-second median';
  return [
    `dispatchd tick wall time is trending up — the recent half of the window's median tick takes ${trend.lateMedian.toFixed(1)}s against ${trend.earlyMedian.toFixed(1)}s earlier.`,
    '',
    `Inside the ${WINDOW_DAYS}-day dispatchd.log window the ledger recorded ${trend.earlySamples + trend.lateSamples} completed 'tick run=' lines: the earlier half's median wall is ${trend.earlyMedian.toFixed(1)}s (${trend.earlySamples} samples) and the recent half's is ${trend.lateMedian.toFixed(1)}s (${trend.lateSamples} samples across ${trend.lateDays} distinct UTC days), a ${move} move; the slowest recorded tick took ${trend.maxWall.toFixed(1)}s.${queueNote}${truncationNote(truncated)}`,
    '',
    EVIDENCE,
    '',
    `Longer ticks delay every launch, reap and status write the dispatcher owes the fleet — the launchd interval does not grow with the work, so sustained wall growth is lost dispatch capacity even while every phase stays inside its own budget (aborted ticks never reach this line; the expired= cells own those). The TICK summaries carry per-phase <name>_s= values: find which phase's seconds grew between the halves, then check whether the growth is honest load (queue depth q=, running-job count in run=) or decay (a scan that lost its bound, a subprocess class appearing in SLOW rows, host disk/network pressure). If tick walls have returned to the earlier median — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

/**
 * Backlog items for the dispatchd tick telemetry's recurring adverse
 * evidence, in a fixed cell order. Total: any read or fold failure
 * yields no items rather than throwing into discovery.
 */
export async function dispatchdTickBacklogItems(opts: DispatchdTickItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const logPath = opts.logPath ?? join(runsDir, DISPATCHD_LOG_RELATIVE);
    const tail = await readLedgerTail(logPath, DISPATCHD_TICK_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const fold = foldDispatchdTickEvents(parseDispatchdTickLog(tail.text), nowMs);
    const limit = Math.max(1, Math.min(opts.limit ?? DISPATCHD_TICK_MAX_ITEMS, DISPATCHD_TICK_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    const push = (cell: string, key: string, title: string, prompt: string, priority: 1 | 2 | 3 = 3): void => {
      if (items.length >= limit) return;
      const hash = createHash('sha256').update(`dispatchd-tick:${cell}:${repo.trim().toLowerCase()}:${key}`).digest('hex').slice(0, 16);
      items.push({
        id: `dispatchd-tick-${cell}-${hash}`,
        title: title.slice(0, MAX_TITLE_CHARS),
        prompt,
        area: 'dispatchd-tick',
        priority,
        ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
      });
    };

    // Whole-tick outcomes first: aborted ticks are lost dispatch cycles.
    for (const { key, track } of sortedCells(fold.expiredPhases)) {
      if (key === DEFER_PHASE || !meetsBar(track)) continue;
      push('phase-expired', key, `dispatchd ticks keep aborting in the '${key}' phase`, phaseExpiredPrompt(key, track, tail.truncated), 2);
    }
    const deferred = fold.expiredPhases.get(DEFER_PHASE);
    if (deferred !== undefined && meetsBar(deferred)) {
      push('maintenance-deferred', DEFER_PHASE, 'dispatchd worktree maintenance keeps missing its tick budget', maintenanceDeferredPrompt(deferred, tail.truncated));
    }
    const trend = wallTrend(fold);
    if (trend !== null) {
      push('wall-trend', 'all', 'dispatchd tick wall time is trending up', wallTrendPrompt(trend, tail.truncated));
    }
    for (const { key, track } of sortedCells(fold.slowCalls)) {
      if (!meetsBar(track)) continue;
      push('slow-call', key, `dispatchd subprocess '${key}' keeps exceeding its speed bar`, slowCallPrompt(key, track, tail.truncated));
    }
    return items;
  } catch {
    return [];
  }
}
