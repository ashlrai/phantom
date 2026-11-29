/**
 * Eng Ops self-aware incident stream → self-improvement backlog items.
 *
 * `~/.ashlr-runs/bin/self_aware.py` (pinned ops machinery, outside this
 * repository) runs a detector tick and appends its findings to
 * <runs>/ledger/incidents.jsonl — the SAME file the autofix pass's
 * IncidentStatusLine rows land in, distinguished by schema: self-aware
 * rows always carry `detector` and `event` ('open', 'resolved',
 * 'withdrawn', 'sample'; the reaper's 'load_reaper' action rows carry
 * no key and are skipped) plus a `key` like 'd:claude',
 * 'b:exit:ai.ashlr.reader1:1' or 'e:load', while autofix rows carry
 * `status`/`reason` and no detector. Until now no reader folded the
 * detector stream at all: autofix-backlog validates only the
 * IncidentStatusLine contract and counts these rows as invalid, the
 * INCIDENT-<key>.md bus files feed `phm autofix`'s per-incident fixers,
 * and ledger/rq-outbox.jsonl plus ledger/incident-lane.jsonl — the same
 * detector's derived outbox and per-lane work-lifecycle journals — are
 * folded separately by self-aware-work-backlog.ts, which reads what
 * happened to the minted work itself. So the recurrence PATTERNS never
 * became work: which
 * lanes keep stalling, which launchd jobs keep exiting, how often the
 * host-load detector fires with the CPU outside dispatchd.
 *
 * selfAwareBacklogItems carries the recorded detector events into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue them exactly like the sibling stuck-job,
 * stray-stop, tick-health and fleet-evidence feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The ledger is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing, unreadable or non-file ledger yields no items.
 *  - Recorded rows only. A row counts only when its own fields validate
 *    — a non-empty detector string, an event in the writer's vocabulary,
 *    a string key, a parseable ts inside the window. Autofix
 *    IncidentStatusLine rows (no detector field) and malformed lines are
 *    skipped, never guessed; the fold never mistakes one writer's rows
 *    for the other's.
 *  - Lifecycle is matched, never assumed. An 'open' is closed by a
 *    later 'resolved' or 'withdrawn' for the same (detector, key) —
 *    matched on the close row's `opened` timestamp when it parses, else
 *    the oldest unmatched open. 'sample' rows carry evidence but no
 *    lifecycle and only feed the host-load statistics. A key whose
 *    latest open has no close is reported as currently open with its
 *    recorded age — the ledger's own state, not a guess.
 *  - Materiality is recorded recurrence. A cell emits only at
 *    SELF_AWARE_RECURRING opens inside the window, or when its oldest
 *    currently-open incident is older than SELF_AWARE_OPEN_STUCK_MS —
 *    the fleet's RECURRING_FAILURES convention applied to detector
 *    episodes, so one unlucky tick never queues a session while a
 *    stall that never clears does.
 *  - Classes stay separate because they need different fixes:
 *    'lane-stall' (dispatch isn't launching queued lane work),
 *    'launchd-exit' and 'launchd-runs' (a launchd job crashlooping or
 *    running far over schedule), 'host-load' (load episodes where the
 *    CPU sits outside dispatchd), and 'detector' (any other detector
 *    recurring on one key, named verbatim).
 *  - Truncation is stated, never hidden. When the bounded tail cut
 *    older rows the cell's counts are a lower bound and the prompt
 *    says so.
 *  - The detectors and the launchd/host machinery they watch are
 *    pinned ops machinery. Items therefore emit only when the backlog
 *    target's repository name is 'phantom' — the same last-segment
 *    rule the sibling fleet-evidence sources apply — and their prompts
 *    direct sessions to fix what this repository owns (the lane
 *    supply, dispatch evidence and queue code in src/core, the
 *    programs the launchd jobs run when they are this repo's, the
 *    detectors' TS-side readers) or report no-change naming
 *    pinned/owner-side causes.
 *  - Dedup is downstream. The item id hashes the cell identity
 *    (class + detector + group — never counts, keys' volatile parts or
 *    timestamps), so a refresh re-derives the same id while the cell
 *    stays material and a recovered cell simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { parseLedgerTs } from '../metrics/loop.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by lane/job/detector diversity. */
export const SELF_AWARE_MAX_ITEMS = 8;
const SELF_AWARE_ITEM_HARD_MAX = 25;
/**
 * Opens one cell needs inside the window before it counts as recurring —
 * the fleet's RECURRING_FAILURES convention the sibling feeds apply.
 */
export const SELF_AWARE_RECURRING = 3;
/**
 * A currently-open incident older than this emits even below the
 * recurring bar: the detector's own record that the condition has not
 * cleared for hours is the stuck signal the count bar can miss.
 */
export const SELF_AWARE_OPEN_STUCK_MS = 6 * 3_600_000;
/** Evidence window: three days matches the sibling fleet-evidence feeds. */
export const SELF_AWARE_WINDOW_HOURS = 72;
/** Bounded tail for the detector ledger; a row is ~1-3 KB so this covers tens of thousands of events. */
const INCIDENTS_TAIL_BYTES = 4 * 1024 * 1024;
/** Ledger file under <runsDir>/ledger/ — shared with the autofix IncidentStatusLine rows. */
const INCIDENTS_FILE = 'incidents.jsonl';
/** The writer's lifecycle event vocabulary (self_aware.py). */
const LIFECYCLE_EVENTS = new Set(['open', 'resolved', 'withdrawn']);
const SAMPLE_EVENTS = new Set(['sample']);
/** Detector ids the fold classes explicitly; every other detector lands in the generic 'detector' class. */
const LANE_STALL_DETECTOR = 'd_lane_stall';
const LAUNCHD_EXIT_DETECTOR = 'b_launchd_exit';
const LAUNCHD_RUNS_DETECTOR = 'b_launchd_runs';
const HOST_LOAD_DETECTOR = 'e_load';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded text is unbounded; flatten, scrub and cap before use. */
const MAX_FIELD_CHARS = 120;
/** Distinct tallies quoted inside one prompt. */
const MAX_PROMPT_TALLIES = 4;
/** The fleet's own repository label: detector evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface SelfAwareItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding ledger/incidents.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default SELF_AWARE_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default SELF_AWARE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and open ages (default: now). */
  now?: Date;
}

/** The fold classes; they need different fixes so they never share a cell. */
export type SelfAwareClass = 'lane-stall' | 'launchd-exit' | 'launchd-runs' | 'host-load' | 'detector';

/** One validated detector event: when it happened (epoch ms) and the row's own recorded fields. */
export interface SelfAwareEvent {
  detector: string;
  event: 'open' | 'resolved' | 'withdrawn' | 'sample';
  key: string;
  atMs: number;
  /** The open's own timestamp on close rows (`opened`), parsed; null elsewhere. */
  openedMs: number | null;
  /** Sanitized recorded summary, when the row carries one. */
  summary: string | null;
  /** Sanitized lane label for lane-stall rows (evidence.lane), else null. */
  lane: string | null;
  /** Sanitized launchd label parsed from the key, for the launchd classes. */
  label: string | null;
  /** Recorded numbers the prompt quotes, each null when the row did not carry a usable value. */
  queued: number | null;
  running: number | null;
  target: number | null;
  minutesSinceLaunch: number | null;
  paused: boolean | null;
  held: boolean | null;
  lastExitCode: number | null;
  exitState: string | null;
  runsPer10Min: number | null;
  scheduledPer10Min: number | null;
  load1: number | null;
  shareOutside: number | null;
  cpuOutsidePct: number | null;
  /** Top outside-CPU names a host-load row's attribution recorded, sanitized and capped. */
  topOutside: string[];
}

/** One (class, group) cell: the detector episodes recorded inside the window. */
export interface SelfAwareCell {
  cls: SelfAwareClass;
  /** Sanitized group label — the lane, launchd label, 'load', or '<detector>:<key>'. */
  group: string;
  /** Detector id verbatim. */
  detector: string;
  /** 'open' events inside the window. */
  opens: number;
  /** 'resolved' + 'withdrawn' events inside the window. */
  closes: number;
  /** Opens with no matching close — the ledger's currently-open incidents. */
  openNow: number;
  /** Epoch ms of the oldest currently-open incident's open; null when none is open. */
  oldestOpenMs: number | null;
  /** Newest recorded summary across the cell's open rows (sanitized), when any carried one. */
  summary: string | null;
  /** The cell's newest open row's recorded numbers, each null when unrecorded. */
  queued: number | null;
  running: number | null;
  target: number | null;
  minutesSinceLaunch: number | null;
  paused: boolean | null;
  held: boolean | null;
  lastExitCode: number | null;
  exitState: string | null;
  runsPer10Min: number | null;
  scheduledPer10Min: number | null;
  load1: number | null;
  shareOutside: number | null;
  cpuOutsidePct: number | null;
  topOutside: string[];
  /** ISO bounds of the cell's recorded opens; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when the source ledger's bounded tail cut older rows: counts are a lower bound. */
  lowerBound: boolean;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Ledger-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const boolOrNull = (v: unknown): boolean | null => typeof v === 'boolean' ? v : null;
const textOrNull = (v: unknown, max = MAX_FIELD_CHARS): string | null =>
  typeof v === 'string' && v.trim() !== '' ? fieldText(v, max) : null;

function evidenceOf(row: Record<string, unknown>): Record<string, unknown> {
  const ev = row['evidence'];
  return ev !== null && typeof ev === 'object' && !Array.isArray(ev) ? ev as Record<string, unknown> : {};
}

/** 'b:exit:<label>:<code>' → '<label>'; 'b:runs:<label>' → '<label>'; anything else → null. */
function launchdLabel(key: string): string | null {
  const exit = /^b:exit:(.+):\d+$/.exec(key);
  if (exit) return fieldText(exit[1]!, MAX_FIELD_CHARS) || null;
  const runs = /^b:runs:(.+)$/.exec(key);
  if (runs) return fieldText(runs[1]!, MAX_FIELD_CHARS) || null;
  return null;
}

/** The (class, group) a detector row folds into; lane/label are the row's own parsed fields. */
function cellIdentity(e: Pick<SelfAwareEvent, 'detector' | 'key' | 'lane' | 'label'>): { cls: SelfAwareClass; group: string } {
  if (e.detector === LANE_STALL_DETECTOR) {
    const fallback = e.key.startsWith('d:') ? e.key.slice(2) : '';
    const group = e.lane ?? (fallback || 'unknown');
    return { cls: 'lane-stall', group };
  }
  if (e.detector === LAUNCHD_EXIT_DETECTOR) return { cls: 'launchd-exit', group: e.label ?? e.key };
  if (e.detector === LAUNCHD_RUNS_DETECTOR) return { cls: 'launchd-runs', group: e.label ?? e.key };
  if (e.detector === HOST_LOAD_DETECTOR) return { cls: 'host-load', group: 'load' };
  return { cls: 'detector', group: `${e.detector}:${e.key}` };
}

/** Top outside-CPU names a host-load row's attribution recorded, sanitized and capped. */
function topOutsideNames(ev: Record<string, unknown>): string[] {
  const top = ev['top5_outside'];
  if (!Array.isArray(top)) return [];
  const names = new Map<string, number>();
  for (const entry of top.slice(0, 8)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const name = textOrNull(e['command'], 60) ?? textOrNull(e['exe'], 60);
    if (name !== null) names.set(name, (names.get(name) ?? 0) + 1);
  }
  return [...names.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, MAX_PROMPT_TALLIES).map(([n]) => n);
}

/**
 * Pure: validate one parsed incidents.jsonl line as a self-aware detector
 * row. The discriminator is the writer's own schema — a non-empty
 * `detector` string plus an `event` in the recorded vocabulary — so
 * autofix IncidentStatusLine rows (status/reason, no detector) and
 * malformed lines return null, never a guess.
 */
export function parseSelfAwareRow(value: unknown, cutoffMs: number, nowMs: number): SelfAwareEvent | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const detector = row['detector'];
  if (typeof detector !== 'string' || detector.trim() === '') return null;
  const event = row['event'];
  if (typeof event !== 'string' || (!LIFECYCLE_EVENTS.has(event) && !SAMPLE_EVENTS.has(event))) return null;
  const key = row['key'];
  if (typeof key !== 'string' || key.trim() === '') return null;
  const atMs = parseLedgerTs(row['ts']);
  if (atMs === null || atMs < cutoffMs || atMs > nowMs) return null;
  const detectorText = fieldText(detector.trim(), 60);
  const keyText = fieldText(key.trim(), MAX_FIELD_CHARS);
  if (detectorText === '' || keyText === '') return null;
  const ev = evidenceOf(row);
  const isLaneStall = detectorText === LANE_STALL_DETECTOR;
  const isLaunchd = detectorText === LAUNCHD_EXIT_DETECTOR || detectorText === LAUNCHD_RUNS_DETECTOR;
  const isHostLoad = detectorText === HOST_LOAD_DETECTOR;
  return {
    detector: detectorText,
    event: event as SelfAwareEvent['event'],
    key: keyText,
    atMs,
    openedMs: parseLedgerTs(row['opened']),
    summary: textOrNull(row['summary']),
    lane: isLaneStall ? textOrNull(ev['lane']) : null,
    label: isLaunchd ? launchdLabel(keyText) : null,
    queued: finite(ev['queued']) ? ev['queued'] : null,
    running: finite(ev['running']) ? ev['running'] : null,
    target: finite(ev['target']) ? ev['target'] : null,
    minutesSinceLaunch: finite(ev['minutes_since_launch']) ? ev['minutes_since_launch'] : null,
    paused: boolOrNull(ev['paused']),
    held: boolOrNull(ev['held']),
    lastExitCode: finite(ev['last_exit_code']) ? ev['last_exit_code'] : null,
    exitState: textOrNull(ev['state']),
    runsPer10Min: finite(ev['per_10min']) ? ev['per_10min'] : null,
    scheduledPer10Min: finite(ev['scheduled_per_10min']) ? ev['scheduled_per_10min'] : null,
    load1: finite(ev['load1']) ? ev['load1'] : null,
    shareOutside: finite(ev['share_outside']) ? ev['share_outside'] : null,
    cpuOutsidePct: finite(ev['cpu_outside_dispatchd_pct']) ? ev['cpu_outside_dispatchd_pct'] : null,
    topOutside: isHostLoad ? topOutsideNames(ev) : [],
  };
}

/**
 * Pure: parse one incidents.jsonl file's text into validated detector
 * events plus the count of lines that were not on-contract detector
 * rows (autofix rows, malformed JSON, untimestamped or out-of-window
 * lines — all skipped, never guessed).
 */
export function parseSelfAwareJournal(text: string, cutoffMs: number, nowMs: number): { events: SelfAwareEvent[]; invalidRows: number } {
  const events: SelfAwareEvent[] = [];
  let invalidRows = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { invalidRows++; continue; }
    const event = parseSelfAwareRow(value, cutoffMs, nowMs);
    if (event === null) { invalidRows++; continue; }
    events.push(event);
  }
  return { events, invalidRows };
}

interface PendingOpen { atMs: number; cell: string }

interface CellAcc {
  cls: SelfAwareClass;
  group: string;
  detector: string;
  opens: number;
  closes: number;
  summary: string | null;
  lastOpen: SelfAwareEvent | null;
  firstMs: number | null;
  lastMs: number | null;
  topOutside: Map<string, number>;
  openNow: number;
  oldestOpenMs: number | null;
}

const cellKey = (cls: SelfAwareClass, group: string, detector: string): string => JSON.stringify([cls, group, detector]);

/**
 * Pure: fold validated detector events into per-(class, group) cells.
 * Events are processed in timestamp order; opens and closes match per
 * (detector, key) — a close matches the open carrying its `opened`
 * timestamp when that parses, else the oldest unmatched open. Unmatched
 * opens at the end are the ledger's currently-open incidents. Cells are
 * returned with every recorded tally; the caller applies the emit bar.
 */
export function foldSelfAwareCells(events: readonly SelfAwareEvent[]): SelfAwareCell[] {
  const order = [...events].sort((a, b) => a.atMs - b.atMs || a.key.localeCompare(b.key));
  const pending = new Map<string, PendingOpen[]>();
  const cells = new Map<string, CellAcc>();
  const accFor = (e: SelfAwareEvent): { acc: CellAcc; key: string } => {
    const { cls, group } = cellIdentity(e);
    const key = cellKey(cls, group, e.detector);
    let acc = cells.get(key);
    if (acc === undefined) {
      acc = { cls, group, detector: e.detector, opens: 0, closes: 0, summary: null, lastOpen: null, firstMs: null, lastMs: null, topOutside: new Map(), openNow: 0, oldestOpenMs: null };
      cells.set(key, acc);
    }
    acc.firstMs = acc.firstMs === null ? e.atMs : Math.min(acc.firstMs, e.atMs);
    acc.lastMs = acc.lastMs === null ? e.atMs : Math.max(acc.lastMs, e.atMs);
    return { acc, key };
  };

  for (const e of order) {
    const { acc, key } = accFor(e);
    const pkey = `${e.detector}${e.key}`;
    if (e.event === 'open') {
      acc.opens += 1;
      acc.lastOpen = e;
      if (e.summary !== null) acc.summary = e.summary;
      for (const name of e.topOutside) acc.topOutside.set(name, (acc.topOutside.get(name) ?? 0) + 1);
      const list = pending.get(pkey) ?? [];
      list.push({ atMs: e.atMs, cell: key });
      pending.set(pkey, list);
      continue;
    }
    if (e.event === 'resolved' || e.event === 'withdrawn') {
      acc.closes += 1;
      const list = pending.get(pkey);
      if (list !== undefined && list.length > 0) {
        // The writer stamps the close with the open's own ts (`opened`);
        // an exact match beats FIFO when several incidents share a key.
        let idx = -1;
        if (e.openedMs !== null) {
          idx = list.findIndex((o) => Math.abs(o.atMs - e.openedMs!) < 1000);
        }
        if (idx < 0) idx = 0;
        list.splice(idx, 1);
      }
      continue;
    }
    // 'sample': evidence only — feed host-load statistics, no lifecycle.
    if (e.detector === HOST_LOAD_DETECTOR) {
      for (const name of e.topOutside) acc.topOutside.set(name, (acc.topOutside.get(name) ?? 0) + 1);
    }
  }

  for (const list of pending.values()) {
    for (const o of list) {
      const acc = cells.get(o.cell);
      if (acc === undefined) continue;
      acc.openNow += 1;
      acc.oldestOpenMs = acc.oldestOpenMs === null ? o.atMs : Math.min(acc.oldestOpenMs, o.atMs);
    }
  }

  const topText = (m: Map<string, number>): string[] =>
    [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, MAX_PROMPT_TALLIES).map(([n]) => n);
  return [...cells.values()].map((acc) => {
    const lo = acc.lastOpen;
    return {
      cls: acc.cls,
      group: acc.group,
      detector: acc.detector,
      opens: acc.opens,
      closes: acc.closes,
      openNow: acc.openNow,
      oldestOpenMs: acc.oldestOpenMs,
      summary: acc.summary,
      queued: lo?.queued ?? null,
      running: lo?.running ?? null,
      target: lo?.target ?? null,
      minutesSinceLaunch: lo?.minutesSinceLaunch ?? null,
      paused: lo?.paused ?? null,
      held: lo?.held ?? null,
      lastExitCode: lo?.lastExitCode ?? null,
      exitState: lo?.exitState ?? null,
      runsPer10Min: lo?.runsPer10Min ?? null,
      scheduledPer10Min: lo?.scheduledPer10Min ?? null,
      load1: lo?.load1 ?? null,
      shareOutside: lo?.shareOutside ?? null,
      cpuOutsidePct: lo?.cpuOutsidePct ?? null,
      topOutside: acc.cls === 'host-load' ? topText(acc.topOutside) : (lo?.topOutside ?? []),
      firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
      lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
      lowerBound: false,
    } satisfies SelfAwareCell;
  }).sort((a, b) => b.opens - a.opens || a.group.localeCompare(b.group) || a.cls.localeCompare(b.cls));
}

const NO_CHANGE = 'If the window has rolled forward, the episodes were a one-off burst the fleet recovered from, the opens were the detector correctly flagging conditions that cleared on their own, the causes are owner-only or pinned ops machinery (credentials, billing, host load, Security GATES v3 files under contrib/mac and ~/.ashlr-runs/bin, the self_aware.py producer itself), or the fixes already landed — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the detector stream's consumers are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is <runs>/ledger/incidents.jsonl — the Eng Ops self_aware.py detector tick\'s append-only event ledger (rows carry detector + event: open/resolved/withdrawn/sample), one bounded tail read — shared with the autofix pass\'s IncidentStatusLine rows, which carry status/reason and no detector field. The same detector\'s derived journals, ledger/rq-outbox.jsonl (per-incident RQ outbox rows) and ledger/incident-lane.jsonl (per-key work-lifecycle events), are folded by self-aware-work-backlog.ts for the minted work\'s own outcomes. `phm autofix` consumes the INCIDENT-<key>.md bus files for per-incident fixes; this fold is the recurrence view those fixes never aggregate.';

function numText(n: number | null, unit = ''): string {
  return n === null ? 'unknown' : `${n}${unit}`;
}

function seenText(cell: SelfAwareCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function openText(cell: SelfAwareCell, nowMs: number): string {
  if (cell.openNow === 0) return '';
  const age = cell.oldestOpenMs === null ? '' : `, oldest open for ${Math.round(Math.max(0, nowMs - cell.oldestOpenMs) / 3_600_000 * 10) / 10}h`;
  return ` ${cell.openNow} incident(s) still open per the ledger${age}.`;
}

function boundText(cell: SelfAwareCell): string {
  return cell.lowerBound ? ' The ledger tail was truncated, so these counts are a lower bound.' : '';
}

function summaryText(cell: SelfAwareCell): string {
  return cell.summary === null ? '' : ` Latest recorded summary: "${cell.summary}".`;
}

function laneStallPrompt(cell: SelfAwareCell, nowMs: number): string {
  const lane = cell.group;
  const pauseHeld = `${cell.paused === true ? ', lane paused' : ''}${cell.held === true ? ', lane held' : ''}`;
  return [
    `Phantom's self-aware detector keeps flagging lane '${lane}' as stalled — ${cell.opens} open incident(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each 'd_lane_stall' open records queued work the lane never launched: latest episode queued=${numText(cell.queued)}, running=${numText(cell.running)}, target=${numText(cell.target)}, ${cell.minutesSinceLaunch === null ? 'minutes since last launch unknown' : `${cell.minutesSinceLaunch} min since last launch`}${pauseHeld}.${summaryText(cell)}${seenText(cell)}${openText(cell, nowMs)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `The detector and its INCIDENT bus files are pinned ops machinery (self_aware.py under ~/.ashlr-runs/bin, Security-reviewed, never edited live). What this repository owns is the lane supply side the stall measures: lane targets and holds (src/core/fleet/runs-lane-targets.ts and the runs-lane-hold modules), admission and pacing (src/core/queue/admission.ts and siblings), engine availability and lane plans in the tick's dispatch context (src/core/fleet/tick-hooks-live.ts, dispatch-router.ts), and every detector that reads this evidence.`,
    '',
    `Find why queued work is not launching on '${lane}': join metrics/jobs.jsonl for the lane's launch/claim/fill rows in the same window, check whether the lane's target, hold, pause or engine mapping explains the gap, whether admission is refusing launches the queue could serve elsewhere, or whether the cause is pinned/host-side. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function launchdExitPrompt(cell: SelfAwareCell, nowMs: number): string {
  const label = cell.group;
  return [
    `Phantom's self-aware detector keeps flagging launchd job '${label}' exiting nonzero — ${cell.opens} open incident(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each 'b_launchd_exit' open records a nonzero last exit: latest last_exit_code=${numText(cell.lastExitCode)}, state='${cell.exitState ?? 'unknown'}'${cell.runsPer10Min !== null ? `, ~${cell.runsPer10Min}/10min` : ''}.${summaryText(cell)}${seenText(cell)}${openText(cell, nowMs)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `The launchd plists, launchctl and the self_aware.py detector are pinned ops machinery. The autofix pass already runs a launchd-crashloop fixer for these INCIDENT files — this fold is the recurrence view: exits that keep coming back after (or despite) that path. What this repository owns is the program side when the job runs this repo's code (the phm CLI, its daemons and timers), the crash handlers and exit paths in src/, and every detector that reads this evidence.`,
    '',
    `Find whether the exits are this repository's to fix: identify what '${label}' runs (its plist ProgramArguments under ~/Library/LaunchAgents or the runs-dir LaunchAgents), whether a phantom command is exiting nonzero on a path src/ owns — an uncaught throw, a missing dep, a config the CLI should degrade on — or whether the cause is ops-pinned/host-side. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function launchdRunsPrompt(cell: SelfAwareCell, nowMs: number): string {
  const label = cell.group;
  return [
    `Phantom's self-aware detector keeps flagging launchd job '${label}' running far over its schedule — ${cell.opens} open incident(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each 'b_launchd_runs' open records runs above the scheduled rate: latest ~${numText(cell.runsPer10Min)}/10min against a scheduled ${numText(cell.scheduledPer10Min)}/10min, last_exit_code=${numText(cell.lastExitCode)}, state='${cell.exitState ?? 'unknown'}'.${summaryText(cell)}${seenText(cell)}${openText(cell, nowMs)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `The launchd plists, launchctl and the self_aware.py detector are pinned ops machinery; a job running up means it is crash-looping or being re-spawned without bound. What this repository owns is the program side when '${label}' runs this repo's code — a phantom command that exits immediately and gets relaunched, a timer that fires faster than its work completes — plus every detector that reads this evidence.`,
    '',
    `Find why '${label}' keeps running: a phantom CLI invoked on a schedule that crashes or no-ops fast enough to respawn, a KeepAlive/ThrottleInterval mismatch, or work that never finishes inside its interval. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function hostLoadPrompt(cell: SelfAwareCell, nowMs: number): string {
  return [
    `Phantom's self-aware detector keeps opening host-load incidents — ${cell.opens} episode(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each 'e_load' open records load1 above the CPU-count bar sustained over the window with the CPU held outside dispatchd: latest load1=${numText(cell.load1)}, cpu_outside_dispatchd=${numText(cell.cpuOutsidePct)}%, share_outside=${cell.shareOutside === null ? 'unknown' : `${Math.round(cell.shareOutside * 100)}%`}${cell.topOutside.length > 0 ? `, top outside CPU: ${cell.topOutside.join(', ')}` : ''}.${summaryText(cell)}${seenText(cell)}${openText(cell, nowMs)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `The detector, its renice reaper (e_load_reaper load_reaper rows) and the host itself are pinned ops machinery — renice/reap of user apps is Core-only per the detector's own note. What this repository owns is everything downstream of the signal: the host-load history the blocked-launch path already folds (src/core/fleet/load-history.ts, src/core/improve/load-backlog.ts), the admission gate that holds launches under load (src/core/queue/admission.ts), the efficiency and memory folds that read the same host evidence, and every detector that consumes this ledger.`,
    '',
    `Find whether the recurring outside-dispatchd load is something this fleet should route around or shed earlier: whether admission's host-load bars track the detector's own window, whether launches held for load cluster on the same outside processes the detector names, whether the fleet's own non-dispatchd children (desktop helpers, MCP servers, local model servers) are the top outside CPU the samples keep naming, or whether the cause is owner-side/host state. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function detectorPrompt(cell: SelfAwareCell, nowMs: number): string {
  return [
    `Phantom's self-aware detector '${cell.detector}' keeps opening incidents on '${cell.group}' — ${cell.opens} open incident(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Recorded detector episodes for this key; latest recorded summary: ${cell.summary === null ? 'none' : `"${cell.summary}"`}.${seenText(cell)}${openText(cell, nowMs)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `The detector that emits this class and the machinery it watches are pinned ops machinery outside this repository. What this repository owns is every TS-side reader and responder of the same condition — the queue, fleet, routing and improve code in src/core that would act on it — plus the detectors' own evidence contracts.`,
    '',
    `Find what '${cell.detector}' is measuring and whether this repository owns the condition: read the detector's summary and evidence fields, identify the subsystem it watches, and check whether a src/core fold, gate or fix should carry the response the INCIDENT bus file currently leaves to per-incident autofix. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const TITLES: Record<SelfAwareClass, (cell: SelfAwareCell) => string> = {
  'lane-stall': (c) => `Self-aware detector keeps flagging lane '${c.group}' as stalled`,
  'launchd-exit': (c) => `Self-aware detector keeps flagging launchd '${c.group}' exiting nonzero`,
  'launchd-runs': (c) => `Self-aware detector keeps flagging launchd '${c.group}' running over schedule`,
  'host-load': () => `Self-aware detector keeps opening host-load incidents`,
  'detector': (c) => `Self-aware detector '${c.detector}' keeps recurring on '${c.group}'`,
};

const PROMPTS: Record<SelfAwareClass, (cell: SelfAwareCell, nowMs: number) => string> = {
  'lane-stall': laneStallPrompt,
  'launchd-exit': launchdExitPrompt,
  'launchd-runs': launchdRunsPrompt,
  'host-load': hostLoadPrompt,
  'detector': detectorPrompt,
};

function selfAwareItem(cell: SelfAwareCell, repo: string, nowMs: number): CloudBacklogItem {
  const id = `fleet-self-aware-${createHash('sha256').update(`self-aware:${cell.cls}:${cell.detector}:${cell.group}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: TITLES[cell.cls](cell).slice(0, MAX_TITLE_CHARS),
    prompt: PROMPTS[cell.cls](cell, nowMs),
    area: 'self-aware',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the self-aware detector stream's recurring
 * (class, group) cells. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function selfAwareBacklogItems(opts: SelfAwareItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the detector's own readers apply: explicit dir,
    // then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const cutoffMs = nowMs - (opts.windowHours ?? SELF_AWARE_WINDOW_HOURS) * 3_600_000;
    const tail = await readLedgerTail(join(runsDir, 'ledger', INCIDENTS_FILE), INCIDENTS_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const { events } = parseSelfAwareJournal(tail.text, cutoffMs, nowMs);
    if (events.length === 0) return [];
    const cells = foldSelfAwareCells(events)
      .map((cell) => ({ ...cell, lowerBound: tail.truncated === true }))
      .filter((cell) => cell.opens >= SELF_AWARE_RECURRING
        || (cell.oldestOpenMs !== null && nowMs - cell.oldestOpenMs > SELF_AWARE_OPEN_STUCK_MS));
    const limit = Math.max(1, Math.min(opts.limit ?? SELF_AWARE_MAX_ITEMS, SELF_AWARE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => selfAwareItem(cell, repo, nowMs));
  } catch {
    return [];
  }
}
