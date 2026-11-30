/**
 * Caps-sweep journal EMPTY_READY starvation → self-improvement backlog items.
 *
 * The fleet dispatcher's dynamic-caps sweep appends to
 * export/caps-sweep.jsonl under the runs directory (~/.ashlr-runs or
 * $ASHLR_RUNS_DIR). The pinned dispatcher writes one row each time a
 * lane's adaptive target finds zero runnable ready lines it can take —
 * its own hinted rows plus spill from held or saturated lanes —
 * recorded on the transition into that state:
 *
 *   {"ts": "2026-11-28 19:08:42", "name": "EMPTY_READY codex-local",
 *    "file": "bin/dispatchd.py", "old": 3,
 *    "new_rule": "ramp blocked: no runnable ready lines (no work, not a health limit)",
 *    "reason": "empty-ready rule (Core 01:55 ET)", "status": "event",
 *    "live": 0}
 *
 * `live` is the lane's running count at the verdict: live 0 means the
 * lane advertised capacity, ran nothing and found nothing it could
 * take; live > 0 means it was running work yet the queue still offered
 * it nothing more — both are the dispatcher's own "no runnable ready
 * lines" verdict, a different evidence class than the occupancy
 * snapshots fleet-ledger-idle-samples.jsonl records (running == 0 with
 * target > 0 only). The journal also carries the install's one-time
 * capacity audit rows (status 'changed'/'proposed'/'kept-*') and the
 * dedupe-first 'changed' rows; those are single-day records, never
 * recurring cells, and only status 'event' EMPTY_READY rows are
 * evidence here.
 *
 * Until now the journal had no reader at all: `phm fleet unfed` folds
 * work-market.jsonl's unfed_capacity rows (lanes with free slots while
 * rows waited under other lanes' hints — work that EXISTS but cannot
 * spill), laneIdleBacklogItems folds occupancy snapshots, and
 * lane-starve reads ready.tsv live — but the dispatcher's own
 * transition record that a lane's admission found zero takeable lines,
 * persisted across days, never became work. A lane that keeps
 * starving while sibling lanes launch is either queue supply shaped
 * wrong for its constraints or capacity advertised for work the
 * market never routes to it; a fleet-wide simultaneous starvation is
 * the queue running dry. emptyReadyBacklogItems carries the recorded
 * transitions into discoverBacklog so `phm improve discover` and the
 * scheduler's autoDiscover queue the investigation exactly like the
 * sibling fleet-evidence feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing, unreadable or oversized-tail-miss yields no
 *    items — a fresh install or a dispatcher revision that stopped
 *    writing simply has no evidence.
 *  - Rows count only under the writer's contract: status 'event', a
 *    name of the exact 'EMPTY_READY <lane>' shape with the lane
 *    matching the dispatcher's lane identifier grammar, a non-negative
 *    integer `live`, and a parseable `ts` (the writer stamps local
 *    'YYYY-MM-DD HH:MM:SS'; parseLedgerTs reads it as host-local, the
 *    same convention every ledger fold applies). Every other line —
 *    the audit rows, dedupe-first rows, malformed JSON, foreign shapes,
 *    untimestamped or future-stamped rows — is skipped, never guessed.
 *  - Recurring means recorded across days: a lane cell emits only when
 *    its in-window transitions reach EMPTY_READY_MIN_EVENTS across
 *    EMPTY_READY_MIN_DAYS distinct UTC days — a single quiet stretch
 *    or a lane newly given a target never queues a session.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - The writer is ops-side: the EMPTY_READY branch lives in the
 *    pinned ~/.ashlr-runs/bin/dispatchd.py adaptive-lane path, which
 *    this repository's contrib/mac/dispatchd.py does not carry — the
 *    journal is the install's record regardless of which dispatcher
 *    revision is pinned, and a re-pinned dispatcher that stops writing
 *    simply stops growing the evidence. Prompts therefore scope the
 *    fix to what this repository owns (queue supply, market
 *    requirements, lane constraint declarations) and keep dispatcher
 *    internals out of scope.
 *  - Dedup is downstream. The item id hashes the lane identity —
 *    never the counts, the live split or timestamps — so a refresh
 *    re-derives the same id while the lane stays starved and a
 *    recovered lane simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { parseLedgerTs } from '../metrics/loop.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; lane cells are bounded by lane diversity. */
export const EMPTY_READY_MAX_ITEMS = 8;
const EMPTY_READY_ITEM_HARD_MAX = 25;
/**
 * EMPTY_READY transitions a lane needs inside the window before the
 * count means recurring starvation rather than a quiet spell — the
 * observed fleet cadence is tens of transitions per lane per day while
 * the queue flaps, so this bar takes roughly half a day of episodes.
 */
export const EMPTY_READY_MIN_EVENTS = 12;
/**
 * Distinct UTC days the transitions must span — the recurring bar every
 * sibling feed applies; same-day bursts are transient.
 */
export const EMPTY_READY_MIN_DAYS = 4;
/** Evidence window: the sibling fleet-evidence convention. */
export const EMPTY_READY_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal. At ~330 bytes a row the
 * observed ~3.6k-row history is ~1.2 MiB; this covers several times
 * that, and prompts state any truncation as a lower bound.
 */
const EMPTY_READY_TAIL_BYTES = 4 * 1024 * 1024;
/** Journal path under the runs dir: export/caps-sweep.jsonl, the writer's own location. */
export const EMPTY_READY_LEDGER_RELATIVE = join('export', 'caps-sweep.jsonl');
/** The fleet's own repository label: dispatch evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Lane identifiers the dispatcher writes (dispatchd lane names). */
const LANE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The writer's exact row name: 'EMPTY_READY ' + lane. */
const EMPTY_READY_NAME = /^EMPTY_READY ([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;

export interface EmptyReadyItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding export/caps-sweep.jsonl; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default EMPTY_READY_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/export/caps-sweep.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default EMPTY_READY_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One validated EMPTY_READY transition: the starving lane and when (epoch ms). */
export interface EmptyReadyEvent {
  lane: string;
  atMs: number;
  /** The lane's running count at the verdict; 0 = advertised capacity ran nothing. */
  live: number;
}

/** One lane cell: transitions the ledger recorded plus the detail the prompt quotes. */
export interface EmptyReadyCell {
  /** Lane name as the dispatcher records it. */
  lane: string;
  /** EMPTY_READY transitions recorded inside the window. */
  count: number;
  /** Distinct UTC days the transitions span inside the window. */
  days: number;
  /** Transitions recorded while the lane ran nothing (live === 0). */
  idleCount: number;
  /** Transitions recorded while the lane was already running work (live > 0). */
  busyCount: number;
  /** ISO bounds of the cell's recorded transitions; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when the source ledger's bounded tail cut older rows: counts are a lower bound. */
  lowerBound: boolean;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const inWindow = (atMs: number, cutoffMs: number, nowMs: number): boolean =>
  atMs >= cutoffMs && atMs <= nowMs;

const utcDay = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/**
 * Pure: the EMPTY_READY rows of a caps-sweep.jsonl tail. Only
 * status:'event' rows whose name is the writer's exact 'EMPTY_READY
 * <lane>' shape, whose lane matches the lane grammar, whose `live` is a
 * non-negative safe integer and whose `ts` parses inside the window
 * count; every other line — the one-time audit rows, dedupe-first
 * 'changed' rows, malformed JSON, foreign shapes, untimestamped or
 * future-stamped rows — is skipped, never guessed.
 */
export function parseEmptyReadyEvents(text: string, cutoffMs: number, nowMs: number): EmptyReadyEvent[] {
  const out: EmptyReadyEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    if (r['status'] !== 'event') continue;
    const name = r['name'];
    if (typeof name !== 'string') continue;
    const lane = EMPTY_READY_NAME.exec(name)?.[1];
    if (lane === undefined || !LANE.test(lane)) continue;
    const live = r['live'];
    if (typeof live !== 'number' || !Number.isSafeInteger(live) || live < 0) continue;
    const atMs = parseLedgerTs(r['ts']);
    if (atMs === null || !inWindow(atMs, cutoffMs, nowMs)) continue;
    out.push({ lane, atMs, live });
  }
  return out;
}

/**
 * Pure: fold validated transitions into per-lane cells. The recurring
 * bar needs both EMPTY_READY_MIN_EVENTS rows and EMPTY_READY_MIN_DAYS
 * distinct UTC days, so a same-day burst — however large — never forms
 * a cell; transitions that keep landing on different days are the
 * standing starvation this feed exists to surface.
 */
export function foldEmptyReadyCells(
  events: readonly EmptyReadyEvent[],
  lowerBound = false,
): EmptyReadyCell[] {
  const cells = new Map<string, {
    lane: string;
    count: number;
    days: Set<string>;
    idleCount: number;
    busyCount: number;
    firstMs: number | null;
    lastMs: number | null;
  }>();
  for (const event of events) {
    let cell = cells.get(event.lane);
    if (cell === undefined) {
      cell = { lane: event.lane, count: 0, days: new Set(), idleCount: 0, busyCount: 0, firstMs: null, lastMs: null };
      cells.set(event.lane, cell);
    }
    cell.count += 1;
    cell.days.add(utcDay(event.atMs));
    if (event.live === 0) cell.idleCount += 1; else cell.busyCount += 1;
    cell.firstMs = cell.firstMs === null ? event.atMs : Math.min(cell.firstMs, event.atMs);
    cell.lastMs = cell.lastMs === null ? event.atMs : Math.max(cell.lastMs, event.atMs);
  }
  return [...cells.values()]
    .filter((cell) => cell.count >= EMPTY_READY_MIN_EVENTS && cell.days.size >= EMPTY_READY_MIN_DAYS)
    .map((cell) => ({
      lane: cell.lane,
      count: cell.count,
      days: cell.days.size,
      idleCount: cell.idleCount,
      busyCount: cell.busyCount,
      firstSeen: cell.firstMs === null ? null : new Date(cell.firstMs).toISOString(),
      lastSeen: cell.lastMs === null ? null : new Date(cell.lastMs).toISOString(),
      lowerBound,
    }))
    .sort((a, b) => b.count - a.count || a.lane.localeCompare(b.lane));
}

const NO_CHANGE = 'If the window has rolled forward, the starvation was a transient — the queue ran dry for a stretch and refilled, the lane was held or retired mid-window, or a dispatcher revision replaced the adaptive path that writes this journal — or the cause is ops-side (lane targets and holds live in the pinned dispatcher, not this repository) — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the writer's ops-side home is named so the session scopes the fix honestly. */
const EVIDENCE = 'The evidence is export/caps-sweep.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR), read once through a bounded tail. The pinned dispatcher (~/.ashlr-runs/bin/dispatchd.py, the adaptive-lane path this repository\'s contrib/mac/dispatchd.py does not carry) appends one status \'event\' row per transition into no_ready_lines — the lane\'s target found zero runnable ready lines it could take: its own hinted rows plus spill from held or saturated lanes, with `live` recording the running count at the verdict. `phm fleet unfed --json` folds the sibling work-market journal for lanes left with free slots while rows waited under other lanes\' hints — work that exists but cannot spill — and laneIdleBacklogItems folds occupancy snapshots; this journal is the dispatcher\'s own persisted starvation verdict, the only record of it.';

function seenText(cell: EmptyReadyCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function boundText(cell: EmptyReadyCell): string {
  return cell.lowerBound ? ' The journal tail was truncated, so these counts are a lower bound.' : '';
}

function emptyReadyPrompt(cell: EmptyReadyCell): string {
  const lane = cell.lane;
  const split = cell.idleCount === 0
    ? `all ${cell.count} while the lane was already running work`
    : cell.busyCount === 0
      ? `all ${cell.count} while the lane ran nothing`
      : `${cell.idleCount} while the lane ran nothing and ${cell.busyCount} while it was already running work`;
  return [
    `Phantom's dispatcher keeps finding no runnable work for lane '${lane}' — ${cell.count} EMPTY_READY transition(s) across ${cell.days} distinct day(s) inside the window, ${split}, the self-improvement work this backlog exists for.`,
    '',
    `Each recorded transition is the dispatcher's own verdict that the lane's adaptive target had zero runnable ready lines it could take — neither rows hinted to '${lane}' nor spill from held or saturated lanes. The verdict persists across days rather than firing once, so this is recurring starvation, not a quiet spell.${seenText(cell)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `This repository owns the supply and constraint sides of the question: whether the queue actually holds work '${lane}' could take (restock producers, router-queue.md specs, work-market requirements cells — needs, tiers, capabilities, data_class, preferred_lane hints), and whether the lane's declared constraints match what the market routes. Work that sits hinted to lanes that never saturate never spills — that is correct market behavior, so a lane starving while siblings launch is either a constraint mismatch or supply shaped for other lanes. When every observed lane starves at once the queue itself ran dry — that is a producer gap, not a routing one. The dispatcher-internal target policy that writes this journal is ops-side and out of scope.`,
    '',
    `Check the overlap before changing anything: ` + '`phm fleet unfed --json`' + ` shows lanes with free slots while rows waited elsewhere, and the jobs ledger (metrics/jobs.jsonl) shows which lanes actually launched inside the window. If '${lane}' launched steadily despite the starvation verdicts — the verdicts mark ramp-blocked ticks, not dead lanes — or every lane shows the same pattern on a dry queue, the evidence does not single out '${lane}' — report no-change and name the evidence. Otherwise find what keeps '${lane}' from taking queued work — a tier or capability the queue never advertises, a hint distribution that never routes to it, or requirements cells it alone fails — and fix what lives here. ${NO_CHANGE}`,
  ].join('\n');
}

function emptyReadyItem(cell: EmptyReadyCell, repo: string): CloudBacklogItem {
  const id = `fleet-empty-ready-${createHash('sha256').update(`empty-ready:${cell.lane}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: `Dispatcher keeps finding no runnable work for lane '${cell.lane}'`.slice(0, MAX_TITLE_CHARS),
    prompt: emptyReadyPrompt(cell),
    area: 'empty-ready',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the caps-sweep journal's recurring per-lane
 * EMPTY_READY starvation cells. Total: any read or fold failure yields
 * no items rather than throwing into discovery.
 */
export async function emptyReadyBacklogItems(opts: EmptyReadyItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const cutoffMs = nowMs - (opts.windowHours ?? EMPTY_READY_WINDOW_HOURS) * 3_600_000;
    const tail = await readLedgerTail(opts.journalPath ?? join(runsDir, EMPTY_READY_LEDGER_RELATIVE), EMPTY_READY_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const events = parseEmptyReadyEvents(tail.text, cutoffMs, nowMs);
    if (events.length === 0) return [];
    const cells = foldEmptyReadyCells(events, tail.truncated === true);
    const limit = Math.max(1, Math.min(opts.limit ?? EMPTY_READY_MAX_ITEMS, EMPTY_READY_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => emptyReadyItem(cell, repo));
  } catch {
    return [];
  }
}
