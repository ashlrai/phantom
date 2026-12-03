/**
 * Leader-tick journal verdicts → self-improvement backlog items.
 *
 * The ai.ashlr.leader-tick LaunchAgent runs every 1800 seconds on the
 * fleet host: /bin/bash ~/.ashlr-runs/bin/leader-tick.sh, which takes
 * watch/leader-tick.lock through /usr/bin/lockf -t 0 and execs
 * leader_tick.py under it. The script re-checks the KILL and
 * LEADER_TICK_OFF sentinels, takes the same lock file again through
 * fcntl.flock(LOCK_EX|LOCK_NB), picks a plan model through the fable
 * pacer, writes one tick-<stamp>.json record under leader/, runs one
 * bounded plan call and one restock pass — and appends exactly one
 * line per invocation to <runs>/watch/leader-tick.log:
 *
 *   YYYY-MM-DD HH:MM:SS ZZZ KILL or LEADER_TICK_OFF present; exit
 *   YYYY-MM-DD HH:MM:SS ZZZ tick lock busy; exit
 *   YYYY-MM-DD HH:MM:SS ZZZ KILL present before plan; exit
 *   YYYY-MM-DD HH:MM:SS ZZZ tick model=<m> (<why>) world=<s> top=<id> share=<n>/<r> mode=<m>/<r> pace=<p>/<r>
 *   YYYY-MM-DD HH:MM:SS ZZZ KILL before plan; skip
 *   YYYY-MM-DD HH:MM:SS ZZZ plan ok=<True|False> model=<m> reason=<r|None> out_len=<n|None>
 *   YYYY-MM-DD HH:MM:SS ZZZ KILL before restock; skip
 *   YYYY-MM-DD HH:MM:SS ZZZ ready backup <name|None>
 *   YYYY-MM-DD HH:MM:SS ZZZ restock.py missing or symlink; skip
 *   YYYY-MM-DD HH:MM:SS ZZZ restock rc=<N> dry=<True|False>
 *
 * The stamp is local wall time plus a %Z zone abbreviation — the
 * abbreviation cannot be resolved to an offset reliably, so rows are
 * read as UTC wall time, the same convention the sibling local-stamp
 * journals apply; every row stays on one clock.
 *
 * Until now the journal had no reader: nothing under src/ folds
 * leader-tick.log, the tick-<stamp>.json records under leader/ are
 * per-tick detail nobody aggregates, and the LaunchAgent's health is
 * invisible to every fleet surface — so a tick that kept exiting on a
 * contended lock, a plan call that kept failing, or a restock input
 * that stayed missing or symlinked looked like quiet ticks between
 * the surviving lines. leaderTickBacklogItems carries the recorded
 * adverse verdicts into discoverBacklog.
 *
 * The observed failure mode this fold exists for: the wrapper takes
 * watch/leader-tick.lock through lockf (a POSIX fcntl lock) for the
 * whole python run while the script then asks fcntl.flock for the
 * same file — on macOS the two lock domains conflict, so every
 * invocation exits 'tick lock busy' and no tick model= heartbeat is
 * ever recorded. That is ops-side pinned machinery (GATES v3 leader
 * wrappers), but the journal is the only place the starvation is
 * visible.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no lock, process
 *    or network is touched. A missing, non-file or unreadable journal
 *    yields no items — unknown stays unknown, never a guessed tally —
 *    while a truncated tail still folds the retained rows with the
 *    prompts stating the counts as lower bounds.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DD HH:MM:SS ZZZ' stamp inside the window, a message in
 *    the closed vocabulary above. Malformed lines, foreign messages
 *    and off-contract rows are skipped, never guessed.
 *  - 'tick lock busy; exit' is the writer's deliberate skip verdict —
 *    it becomes evidence only when the window holds ZERO 'tick
 *    model=' heartbeats: a tick that sometimes wins the lock is
 *    contended, not starved, and contention is by design. The other
 *    adverse classes (plan ok=False, restock rc!=0, restock.py
 *    missing/symlink) emit on the recurring bars alone.
 *  - KILL/LEADER_TICK_OFF exits are the operator's deliberate stop
 *    switch — context for the prompts, never adverse evidence.
 *    Silence is never evidence either: a tick that never launches
 *    (host asleep, agent unloaded) writes no line.
 *  - Recurring means recorded across days: an adverse cell emits only
 *    at LEADER_TICK_MIN_FAILS verdicts across LEADER_TICK_MIN_DAYS
 *    distinct UTC days inside the window — a one-off bad tick never
 *    queues a session.
 *  - The journal describes this install's pinned host machinery, so
 *    items emit only when the backlog target's repository name is
 *    'phantom'. Dedup is downstream: the item id hashes the cell
 *    kind — never counts or timestamps — so a refresh re-derives the
 *    same id while the failure persists and a recovered window simply
 *    stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the four adverse classes bound the cells. */
export const LEADER_TICK_BACKLOG_MAX_ITEMS = 8;
const LEADER_TICK_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const LEADER_TICK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, same convention the sibling folds tolerate. */
const LEADER_TICK_FUTURE_SKEW_MS = 60_000;
/** Adverse verdicts a cell needs inside the window before the count means recurring. */
export const LEADER_TICK_MIN_FAILS = 3;
/** Distinct UTC days the adverse evidence must span — recurring means recorded across days. */
export const LEADER_TICK_MIN_DAYS = 2;
/**
 * Bounded tail of the append-only journal. The tick logs at most one
 * line per 1800-second invocation (~96 lines/day at the observed
 * cadence, a few KiB), so 4 MiB retains far more than the seven-day
 * window; prompts still state any truncation as a lower bound.
 */
const LEADER_TICK_TAIL_BYTES = 4 * 1024 * 1024;
/** Journal path under the runs dir: the watch directory's tick log. */
export const LEADER_TICK_LOG_RELATIVE = 'watch/leader-tick.log';
/** The fleet's own repository label: leader-tick evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Distinct sample messages quoted inside one prompt before the rest is summarized. */
const PROMPT_SAMPLES_MAX = 4;
/** Distinct plan reasons / restock rc codes quoted inside one prompt before the rest is summarized. */
const CODES_MAX = 8;

export interface LeaderTickItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding watch/leader-tick.log; $ASHLR_RUNS_DIR wins when set, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: <runsDir>/watch/leader-tick.log). */
  journalPath?: string;
  /** Most items one call emits (default LEADER_TICK_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default LEADER_TICK_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The verdict classes the writer's closed message vocabulary produces. */
export type LeaderTickVerdict =
  | 'lock-busy'
  | 'heartbeat'
  | 'stop'
  | 'plan-ok'
  | 'plan-fail'
  | 'restock-ok'
  | 'restock-fail'
  | 'restock-missing'
  | 'info';

/** The adverse cell kinds that can emit an item. */
export type LeaderTickCellKind = 'lock-starved' | 'plan-fail' | 'restock-fail' | 'restock-missing';

/** One validated journal line inside or outside the evidence window. */
export interface LeaderTickLine {
  atMs: number;
  utcDay: string;
  verdict: LeaderTickVerdict;
  /** The writer's message text after the stamp ('' when the line carried none). */
  detail: string;
  /** plan-fail lines: the writer's reason token ('broker_down', 'claude_failed', ...). */
  reason: string | null;
  /** restock lines: the writer's rc token ('0', '1', 'None', ...). */
  rc: string | null;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const utcDayOf = (atMs: number): string => dayOfMs(atMs);

// ---------------------------------------------------------------------------
// Parse — one pass over the journal tail
// ---------------------------------------------------------------------------

/**
 * The writer's stamp shape: `time.strftime("%Y-%m-%d %H:%M:%S %Z")` —
 * local wall time plus a zone abbreviation like EST/EDT/UTC. The
 * abbreviation cannot be resolved to an offset reliably, so the wall
 * time is read as UTC (the sibling local-stamp convention); the zone
 * token is validated for shape only.
 */
const STAMP = '(\\d{4}-\\d{2}-\\d{2}) (\\d{2}:\\d{2}:\\d{2}) ([A-Za-z]{2,5})';
const LINE = new RegExp(`^${STAMP} (.*)$`);
/** A line that opens like a record but fails the full contract is counted malformed. */
const TIMESTAMPED = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/;

/** The writer's closed message vocabulary — anything else is off-contract. */
const LOCK_BUSY = 'tick lock busy; exit';
const HEARTBEAT = /^tick model=\S/;
const STOP = /^KILL/;
const PLAN = /^plan ok=(True|False) model=\S+ reason=(\S+) out_len=\S+$/;
const READY_BACKUP = /^ready backup \S+$/;
const RESTOCK_MISSING = 'restock.py missing or symlink; skip';
const RESTOCK = /^restock rc=(\S+) dry=(True|False)$/;

/**
 * Pure: the stamp's wall time read as UTC. Date.parse alone rolls
 * impossible days forward (2026-02-30 parses as March 2) and
 * tolerates impossible clock times, so the calendar date and clock
 * fields are verified before the instant is trusted; NaN stays NaN.
 */
function stampMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

/**
 * Pure: classify one message under the writer's vocabulary. Returns
 * null for foreign text — the caller counts it malformed only when
 * the line carried the stamp shape.
 */
function verdictOf(detail: string): { verdict: LeaderTickVerdict; reason: string | null; rc: string | null } | null {
  if (detail === LOCK_BUSY) return { verdict: 'lock-busy', reason: null, rc: null };
  if (HEARTBEAT.test(detail)) return { verdict: 'heartbeat', reason: null, rc: null };
  if (STOP.test(detail)) return { verdict: 'stop', reason: null, rc: null };
  const plan = PLAN.exec(detail);
  if (plan !== null) {
    return { verdict: plan[1] === 'True' ? 'plan-ok' : 'plan-fail', reason: plan[2]!, rc: null };
  }
  if (detail === RESTOCK_MISSING) return { verdict: 'restock-missing', reason: null, rc: null };
  const restock = RESTOCK.exec(detail);
  if (restock !== null) {
    return { verdict: restock[1] === '0' ? 'restock-ok' : 'restock-fail', reason: null, rc: restock[1]! };
  }
  if (READY_BACKUP.test(detail)) return { verdict: 'info', reason: null, rc: null };
  return null;
}

/**
 * Pure: parse journal text into validated lines plus the count of
 * timestamped rows that failed the writer's contract — bad stamps or
 * messages outside the closed vocabulary. Non-timestamped text (a
 * partial append, stray output) is ignored, never evidence.
 */
export function parseLeaderTickJournal(text: string): { lines: LeaderTickLine[]; invalidRows: number } {
  const lines: LeaderTickLine[] = [];
  let invalidRows = 0;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') continue;
    const m = LINE.exec(line);
    if (m === null) {
      if (TIMESTAMPED.test(line)) invalidRows += 1;
      continue;
    }
    const atMs = stampMs(m[1]!, m[2]!);
    if (!Number.isFinite(atMs)) { invalidRows += 1; continue; }
    const detail = m[4] ?? '';
    const classified = verdictOf(detail);
    if (classified === null) { invalidRows += 1; continue; }
    lines.push({ atMs, utcDay: utcDayOf(atMs), verdict: classified.verdict, detail, reason: classified.reason, rc: classified.rc });
  }
  return { lines, invalidRows };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the parsed lines
// ---------------------------------------------------------------------------

/** Per-verdict evidence accumulated inside the window. */
export interface LeaderTickStat {
  verdict: LeaderTickVerdict;
  /** Lines of this verdict recorded inside the window. */
  count: number;
  /** Distinct UTC days the verdicts landed on. */
  days: Set<string>;
  /** Distinct scrubbed message samples, capped at PROMPT_SAMPLES_MAX. */
  samples: string[];
  /** True when more distinct samples existed than were kept. */
  sampleOverflow: boolean;
  /** plan-fail lines: distinct reason tokens, capped at CODES_MAX. */
  reasons: Set<string>;
  /** restock-fail lines: distinct rc tokens, capped at CODES_MAX. */
  rcCodes: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
}

export interface LeaderTickFold {
  /** Per-verdict stats for every verdict seen inside the window. */
  stats: Map<LeaderTickVerdict, LeaderTickStat>;
  /** Parsed lines inside the window. */
  records: number;
  /** Parsed lines outside the window. */
  outsideWindow: number;
}

const newStat = (verdict: LeaderTickVerdict): LeaderTickStat =>
  ({ verdict, count: 0, days: new Set(), samples: [], sampleOverflow: false, reasons: new Set(), rcCodes: new Set(), firstMs: null, lastMs: null });

/** Journal-recorded strings are untrusted text; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

function addSample(stat: LeaderTickStat, detail: string): void {
  const cleaned = fieldText(detail === '' ? '-' : detail);
  if (cleaned === '') return;
  if (stat.samples.includes(cleaned)) return;
  if (stat.samples.length >= PROMPT_SAMPLES_MAX) { stat.sampleOverflow = true; return; }
  stat.samples.push(cleaned);
}

function addCode(set: Set<string>, value: string | null): void {
  if (value === null) return;
  if (set.size < CODES_MAX || set.has(value)) set.add(value);
}

/**
 * Pure: fold validated journal lines into per-verdict stats. Only
 * in-window lines count; 'stop' verdicts are the operator's
 * deliberate KILL/LEADER_TICK_OFF switch and never adverse evidence,
 * 'heartbeat'/'plan-ok'/'restock-ok'/'info' are the success context
 * the prompts quote. Cells stay advisory until the item builder
 * applies the recurring bars and the lock-starvation rule.
 */
export function foldLeaderTickEvidence(
  lines: readonly LeaderTickLine[],
  opts: { nowMs: number; windowMs?: number },
): LeaderTickFold {
  const windowMs = opts.windowMs ?? LEADER_TICK_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const until = opts.nowMs + LEADER_TICK_FUTURE_SKEW_MS;
  const stats = new Map<LeaderTickVerdict, LeaderTickStat>();
  let records = 0;
  let outsideWindow = 0;
  for (const line of lines) {
    if (line.atMs < windowStart || line.atMs > until) {
      outsideWindow += 1;
      continue;
    }
    records += 1;
    let stat = stats.get(line.verdict);
    if (stat === undefined) {
      stat = newStat(line.verdict);
      stats.set(line.verdict, stat);
    }
    stat.count += 1;
    stat.days.add(line.utcDay);
    if (line.verdict === 'plan-fail') addCode(stat.reasons, line.reason);
    if (line.verdict === 'restock-fail' || line.verdict === 'restock-ok') addCode(stat.rcCodes, line.rc);
    addSample(stat, line.detail);
    stat.firstMs = stat.firstMs === null ? line.atMs : Math.min(stat.firstMs, line.atMs);
    stat.lastMs = stat.lastMs === null ? line.atMs : Math.max(stat.lastMs, line.atMs);
  }
  return { stats, records, outsideWindow };
}

/** The adverse cells the fold produced, recurring bars applied. */
export interface LeaderTickCell {
  kind: LeaderTickCellKind;
  /** The verdict stat the cell folds (lock-busy for lock-starved). */
  stat: LeaderTickStat;
}

/**
 * Pure: derive the emittable cells from folded stats. An adverse stat
 * needs LEADER_TICK_MIN_FAILS verdicts across LEADER_TICK_MIN_DAYS
 * distinct UTC days; 'lock-busy' additionally requires ZERO heartbeat
 * verdicts in the window — a tick that sometimes wins the lock is
 * contended, not starved.
 */
export function leaderTickCells(fold: LeaderTickFold): LeaderTickCell[] {
  const recurring = (v: LeaderTickVerdict): LeaderTickStat | null => {
    const stat = fold.stats.get(v);
    return stat !== undefined && stat.count >= LEADER_TICK_MIN_FAILS && stat.days.size >= LEADER_TICK_MIN_DAYS ? stat : null;
  };
  const cells: LeaderTickCell[] = [];
  const lockBusy = recurring('lock-busy');
  const heartbeats = fold.stats.get('heartbeat');
  if (lockBusy !== null && (heartbeats === undefined || heartbeats.count === 0)) {
    cells.push({ kind: 'lock-starved', stat: lockBusy });
  }
  const planFail = recurring('plan-fail');
  if (planFail !== null) cells.push({ kind: 'plan-fail', stat: planFail });
  const restockFail = recurring('restock-fail');
  if (restockFail !== null) cells.push({ kind: 'restock-fail', stat: restockFail });
  const restockMissing = recurring('restock-missing');
  if (restockMissing !== null) cells.push({ kind: 'restock-missing', stat: restockMissing });
  return cells;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

/** The evidence pointers every prompt shares; the journal, its writer and its lock contract are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is watch/leader-tick.log under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — appended once per invocation by leader_tick.py, which the ai.ashlr.leader-tick LaunchAgent runs every 1800 seconds through the ops-side wrapper ~/.ashlr-runs/bin/leader-tick.sh (a GATES v3 pinned leader wrapper). The wrapper takes watch/leader-tick.lock through /usr/bin/lockf -t 0 for the whole python run; the script then asks fcntl.flock(LOCK_EX|LOCK_NB) for the same file — on macOS the POSIX and flock domains conflict, so a wrapper-held lock makes every inner acquisition fail and the script logs \'tick lock busy; exit\'. Each invocation logs exactly one line: a KILL/LEADER_TICK_OFF stop (the operator\'s deliberate off switch), \'tick lock busy; exit\', the \'tick model=\' heartbeat once the lock and stop gates pass, \'plan ok=\' for the single bounded plan call, \'restock rc=\' for the restock pass, \'restock.py missing or symlink; skip\' when the pinned input check refuses, or \'ready backup\' detail. Ticks that never launch (host asleep, agent unloaded) write no line — silence is never evidence; only recorded verdicts count.';

const NO_CHANGE = 'If the window has rolled forward, the failures were a one-off burst the later verdicts recovered from, the operator\'s KILL/LEADER_TICK_OFF stop explains the quiet, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side ops machinery outside this repo — report no-change and name the evidence.';

function spanText(firstMs: number | null, lastMs: number | null): string {
  if (firstMs === null || lastMs === null) return '';
  const first = new Date(firstMs).toISOString();
  const last = new Date(lastMs).toISOString();
  return first === last ? ` Recorded ${first}.` : ` Recorded ${first} through ${last}.`;
}

function coverageNote(truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const notes: string[] = [];
  if (truncated) notes.push('the bounded tail dropped older rows, so every count is a lower bound');
  if (invalidRows > 0) notes.push(`${invalidRows} malformed or off-contract lines dropped`);
  if (outsideWindow > 0) notes.push(`${outsideWindow} lines outside the window not counted`);
  return notes.length === 0 ? '' : ` ${notes.join('; ')}.`;
}

function samplesText(stat: LeaderTickStat): string {
  if (stat.samples.length === 0) return 'no message text was recorded';
  const joined = stat.samples.map((s) => `'${s}'`).join(', ');
  return stat.sampleOverflow ? `${joined}, and more` : joined;
}

function codesText(codes: Set<string>, label: string): string {
  if (codes.size === 0) return '';
  const joined = [...codes].sort().slice(0, 6).join(', ');
  const more = codes.size > 6 ? ` and more` : '';
  return ` ${label}: ${joined}${more}.`;
}

function countText(stat: LeaderTickStat): string {
  return `${stat.count} verdict(s) across ${stat.days.size} UTC days`;
}

function contextText(fold: LeaderTickFold): string {
  const parts: string[] = [];
  const heartbeat = fold.stats.get('heartbeat');
  if (heartbeat !== undefined) {
    const last = heartbeat.lastMs === null ? '' : `, last at ${new Date(heartbeat.lastMs).toISOString()}`;
    parts.push(`the same window recorded ${heartbeat.count} 'tick model=' heartbeat(s)${last}`);
  } else {
    parts.push('no \'tick model=\' heartbeat is recorded inside the window — no tick has gotten past the lock and stop gates');
  }
  const stop = fold.stats.get('stop');
  if (stop !== undefined) parts.push(`${stop.count} deliberate KILL/LEADER_TICK_OFF stop verdict(s)`);
  const planOk = fold.stats.get('plan-ok');
  if (planOk !== undefined) parts.push(`${planOk.count} successful plan verdict(s)`);
  const restockOk = fold.stats.get('restock-ok');
  if (restockOk !== undefined) parts.push(`${restockOk.count} successful restock verdict(s)`);
  return parts.length === 0 ? '' : ` ${parts.join('; ')}.`;
}

function lockStarvedPrompt(cell: LeaderTickCell, fold: LeaderTickFold, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const stat = cell.stat;
  return [
    `Phantom's scheduled leader tick is starved — ${countText(stat)} inside the window carry 'tick lock busy; exit', and no 'tick model=' heartbeat is recorded at all: every scheduled invocation has exited before planning.`,
    '',
    `The ai.ashlr.leader-tick LaunchAgent fires every 1800 seconds. Its wrapper takes watch/leader-tick.lock through lockf for the whole run while leader_tick.py asks fcntl.flock for the same file; on macOS those lock domains conflict, so the inner acquisition can never succeed while the wrapper holds it — the recorded pattern (lock-busy on every line, zero heartbeats) is exactly that double-lock. Whether the daemon's in-process leader tick already covers the function decides if this is redundancy or a real gap.${spanText(stat.firstMs, stat.lastMs)} Recorded messages: ${samplesText(stat)}.${coverageNote(truncated, invalidRows, outsideWindow)}${contextText(fold)}`,
    '',
    EVIDENCE,
    '',
    `Confirm the mechanism before proposing anything: read the live ~/.ashlr-runs/bin/leader-tick.sh and leader_tick.py (read-only — both are GATES v3 pinned ops files agents never edit), check whether another lock holder or a newer wrapper rev changed the contract, and check whether the fleet leader loop or dispatchd already performs the tick's plan/restock duties in-process. If the double-lock is confirmed, the fix is ops-side — drop the wrapper's redundant lockf layer (the script already locks itself) or retire the agent — through the Security re-pin workflow, not a repo diff. If this checkout needs a repo-side artifact (a fleet/manifest.json inventory entry for the untracked leader-tick machinery, or a docs note), land that; otherwise report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function planFailPrompt(cell: LeaderTickCell, fold: LeaderTickFold, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const stat = cell.stat;
  return [
    `Phantom's scheduled leader tick keeps failing its plan call — ${countText(stat)} inside the window carry 'plan ok=False': the tick wins the lock and reaches the plan step, but the bounded model call does not succeed.`,
    '',
    `The plan step runs one claude invocation through the loopback broker after checking broker_up() and the claude binary; ok=False covers broker_down, claude_missing, claude_failed and timeout reasons. The tick still records its heartbeat and still attempts restock afterward, so the queue keeps moving — what is lost is the per-tick bottleneck plan and the tick-<stamp>.json record's plan outcome.${spanText(stat.firstMs, stat.lastMs)} Recorded messages: ${samplesText(stat)}.${codesText(stat.reasons, 'Plan reasons recorded')}${coverageNote(truncated, invalidRows, outsideWindow)}${contextText(fold)}`,
    '',
    EVIDENCE,
    '',
    `Find why the plan call keeps failing: match the recorded reason tokens against the writer's vocabulary (broker_down = the loopback broker did not answer /api/hello, claude_missing = no usable claude binary, claude_failed/timeout = the model call itself). Check metrics/jobs.jsonl and the broker health around the failure times, and whether the model pick (fable vs opus via the pacer) changed. If the recurring cause is pinned host machinery or broker health rather than repo code — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function restockFailPrompt(cell: LeaderTickCell, fold: LeaderTickFold, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const stat = cell.stat;
  return [
    `Phantom's scheduled leader tick keeps failing its restock pass — ${countText(stat)} inside the window carry 'restock rc=<nonzero>': the tick reaches restock but the pinned restock.py exits nonzero under its own lockf wrapper.`,
    '',
    `The restock step runs restock.py under /usr/bin/lockf -t 30 on dispatchd.lock with a 180-second bound — the same queue top-up the selfrun tick performs. A nonzero rc means the top-up pass itself failed; dry=True marks a --dry-run pass, which still exercises the same code path.${spanText(stat.firstMs, stat.lastMs)} Recorded messages: ${samplesText(stat)}.${codesText(stat.rcCodes, 'Exit codes recorded')}${coverageNote(truncated, invalidRows, outsideWindow)}${contextText(fold)}`,
    '',
    EVIDENCE,
    '',
    `Find why restock keeps exiting nonzero: the writer records only the rc, so reproduce against a scratch runs dir — restock.py appends its own detail elsewhere under the runs dir, and queue/ready.tsv depth plus metrics/jobs.jsonl show whether the top-up is starving lanes. If the recurring cause is pinned host machinery rather than repo code — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function restockMissingPrompt(cell: LeaderTickCell, fold: LeaderTickFold, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const stat = cell.stat;
  return [
    `Phantom's scheduled leader tick keeps refusing its restock input — ${countText(stat)} inside the window carry 'restock.py missing or symlink; skip': the pinned-input check finds no usable restock.py under the runs bin.`,
    '',
    `The writer refuses a missing or symlinked ~/.ashlr-runs/bin/restock.py rather than run unreviewed code — the same fail-closed contract the sha-pin gates enforce elsewhere. While it fires, every tick's restock pass is skipped: the queue gets no top-up from this path.${spanText(stat.firstMs, stat.lastMs)} Recorded messages: ${samplesText(stat)}.${coverageNote(truncated, invalidRows, outsideWindow)}${contextText(fold)}`,
    '',
    EVIDENCE,
    '',
    `Find what happened to the input: check whether ~/.ashlr-runs/bin/restock.py exists as a regular file (the writer's is_file() and not is_symlink() test), whether a fleet sync or Security re-pin removed or replaced it, and whether fleet/manifest.json still classifies it — the reviewable mirror is contrib/mac/restock.py if the manifest tracks one. A missing pinned input is an ops incident to restore through the sanctioned install/re-pin path, not a repo diff; report no-change and name the evidence unless this checkout needs a manifest or docs correction. ${NO_CHANGE}`,
  ].join('\n');
}

function cellPrompt(cell: LeaderTickCell, fold: LeaderTickFold, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  switch (cell.kind) {
    case 'lock-starved': return lockStarvedPrompt(cell, fold, truncated, invalidRows, outsideWindow);
    case 'plan-fail': return planFailPrompt(cell, fold, truncated, invalidRows, outsideWindow);
    case 'restock-fail': return restockFailPrompt(cell, fold, truncated, invalidRows, outsideWindow);
    case 'restock-missing': return restockMissingPrompt(cell, fold, truncated, invalidRows, outsideWindow);
  }
}

function cellTitle(cell: LeaderTickCell): string {
  switch (cell.kind) {
    case 'lock-starved': return 'leader tick starved: every scheduled tick exits on a held lock';
    case 'plan-fail': return 'leader tick plan call keeps failing';
    case 'restock-fail': return 'leader tick restock keeps exiting nonzero';
    case 'restock-missing': return 'leader tick restock input missing or symlinked';
  }
}

function leaderTickItem(cell: LeaderTickCell, repo: string, fold: LeaderTickFold, truncated: boolean, invalidRows: number, outsideWindow: number): CloudBacklogItem {
  return {
    id: `fleet-leader-tick-${sha(`leader-tick:${cell.kind}`)}`,
    title: cellTitle(cell).slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell, fold, truncated, invalidRows, outsideWindow),
    area: 'leader-tick',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the leader-tick journal's recurring adverse
 * verdicts. Total: any read or fold failure yields no items rather
 * than throwing into discovery.
 */
export async function leaderTickBacklogItems(opts: LeaderTickItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit dir,
    // then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const journalPath = opts.journalPath ?? join(runsDir, LEADER_TICK_LOG_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const ledger = await readLedgerTail(journalPath, LEADER_TICK_TAIL_BYTES);
    if (ledger.state !== 'read') return [];
    const { lines, invalidRows } = parseLeaderTickJournal(ledger.text);
    const folded = foldLeaderTickEvidence(lines, { nowMs, windowMs: opts.windowMs });
    const items: CloudBacklogItem[] = [];
    for (const cell of leaderTickCells(folded)) {
      items.push(leaderTickItem(cell, repo, folded, ledger.truncated, invalidRows, folded.outsideWindow));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? LEADER_TICK_BACKLOG_MAX_ITEMS, LEADER_TICK_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
