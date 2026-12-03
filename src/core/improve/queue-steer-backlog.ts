/**
 * Queue steer-verdict rows → self-improvement backlog items.
 *
 * The planner-side queue/dispatch-events.log — the stream
 * dispatchEventsCandidates orders before the runs-root file — carries
 * one row per fleet brain event, and four of its kinds are the work
 * queue's own steering verdicts:
 *
 *   - `phm queue top|lane|drop <id>` (steerQueue in
 *     src/core/queue/order.ts, also the desktop and mobile queue
 *     verbs through src/core/verse/fleet-runs-api.ts) rewrites
 *     queue/ready.tsv and the router-queue.md envelope, verifies the
 *     rewrite, and only then appends
 *     `QUEUE_TOP <id> src=phm-queue by=<cli|desktop|mobile>`,
 *     `QUEUE_DROPPED <id> src=phm-queue by=<by>` or
 *     `QUEUE_LANE <id> <from> to <to> src=phm-queue by=<by>` — a row
 *     exists only for a steer that landed.
 *   - `phm queue supersede --apply` (supersedeQueue in
 *     src/core/queue/supersede.ts) archives every older cycle of a
 *     re-minted job family and appends
 *     `SUPERSEDED <id> by <newer> repo=<repo> src=phm-queue-supersede`
 *     per archived row — the queue's own record that a planner
 *     re-issued work whose stale copies were still queued.
 *
 * Until now no reader folded any of them. planner-pass-backlog owns
 * the LEADER rows on the same file and autofill-backlog owns the
 * AUTOFILL schema; the steer kinds were named in neither contract.
 * A job family that kept being hand-dropped, re-laned, promoted or
 * superseded was visible only inside the journal — the fleet's own
 * report that its minting, lane hints or cycle cadence needed manual
 * correction never became work.
 *
 * queueSteerBacklogItems carries the four kinds into discoverBacklog,
 * so `phm improve discover` and the scheduler's autoDiscover queue it
 * exactly like the sibling fleet-evidence sources. Cells group by the
 * recurrence dimension each kind actually records:
 *
 *   - QUEUE_DROPPED and QUEUE_TOP group by jobKind(id) — the
 *     slot-yield convention, the id minus its trailing counter — so
 *     `RQ-DVL-RSI-1796267140` and `RQ-DVL-RSI-1796267200` tally as one
 *     family while genuinely different work stays separate;
 *   - QUEUE_LANE groups by the `<from> -> <to>` lane pair — the
 *     systematic mis-route signal, not the individual job;
 *   - SUPERSEDED groups by repo + family through the writer's own
 *     cycleOf contract — recurring churn of one re-minted family;
 *   - same-kind rows whose rest fails the pinned grammar (missing
 *     src= trailer, off-shape tokens, a SUPERSEDED pair whose ids do
 *     not share one cycleOf family) land in one drift cell: the
 *     writer contract changed or a foreign writer emits the kinds,
 *     and that is itself worth a look.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail at the writer's own path
 *    (queue/dispatch-events.log under the runs dir — never the
 *    runs-root file, a different stream); nothing is written and no
 *    queue file is touched. A missing, non-file, symlinked or
 *    unreadable journal yields no items — an unsteered queue and an
 *    absent one both correctly emit nothing.
 *  - Rows count only under the writers' contract: the shared
 *    `YYYY-MM-DD HH:MM:SS KIND <rest>` event shape, kind inside the
 *    four steer kinds, a localTimestamp stamp inside the window and
 *    not in the future, and the exact src=phm-queue /
 *    src=phm-queue-supersede trailers order.ts and supersede.ts
 *    append. Other kinds on the stream (LEADER, AUTOFILL,
 *    PLANNER_TICK, INBOX, …) belong to their own feeds and are
 *    skipped, never guessed.
 *  - Recurring means days, not bursts: a cell emits only while its
 *    rows reach QUEUE_STEER_MIN_ROWS across QUEUE_STEER_MIN_DAYS
 *    distinct UTC days inside the 168-hour window — one cleanup
 *    session or one supersede sweep stays quiet.
 *  - The QUEUE_* rows carry no repository column, so those cells
 *    describe this install's queue machinery; SUPERSEDED rows do
 *    carry repo= (already repoKey'd by the writer) and still gate on
 *    the fleet repository below. Items emit only when the backlog
 *    target's repository name is 'phantom' — the same last-segment
 *    rule the sibling fleet-evidence sources apply.
 *  - Steer rows are interventions, not outcomes: a QUEUE_DROPPED row
 *    records that someone discarded the job, never why; the prompt
 *    points at the drop/supersede archives and the producing family
 *    rather than asserting a defect.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are lower bounds.
 *  - Dedup is downstream: item ids hash the cell kind and key only —
 *    never counts, ids or timestamps — so a refresh re-derives the
 *    same ids while the pattern persists and a quiet window stops
 *    re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { jobKind } from '../fleet/slot-yield.js';
import { localTimestamp } from '../fleet/runs-parked-queue.js';
import { cycleOf } from '../queue/supersede.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by family × lane-pair × repo diversity. */
export const QUEUE_STEER_BACKLOG_MAX_ITEMS = 10;
const QUEUE_STEER_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const QUEUE_STEER_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds read journals at. At steer-event cadence that covers far
 * more than the window; prompts state any truncation as a lower bound.
 */
export const QUEUE_STEER_TAIL_BYTES = 8 * 1024 * 1024;
/** Recorded steer rows a cell needs inside the window… */
export const QUEUE_STEER_MIN_ROWS = 3;
/** …all inside this many distinct UTC days. */
export const QUEUE_STEER_MIN_DAYS = 2;
/** Journal path under the runs dir: queue/dispatch-events.log — the only file the steer writers append to (never the runs-ROOT file, a different stream). */
export const QUEUE_STEER_EVENTS_RELATIVE = 'queue/dispatch-events.log';
/** The fleet's own repository label: steer evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct job-id samples quoted on a cell before the remainder is summarized. */
const MAX_CELL_SAMPLES = 3;
/** Per-sample character cap inside a prompt. */
const MAX_SAMPLE_CHARS = 60;
const HOUR_MS = 3_600_000;

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

/** The shared dispatch-events row shape planner-pass and the other journal folds parse. */
const EVENT_ROW = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([A-Z][A-Z0-9_-]{0,63})(?: (.*))?$/;
/** Queue-id / lane / repo / surface token shapes: word characters, dots and dashes only — the vocabularies the writers interpolate. */
const TOKEN = /^[\w.-]{1,120}$/;
const SURFACE = /^[\w.-]{1,60}$/;
/**
 * The writers' pinned trailers, verbatim from order.ts and
 * supersede.ts: steer rows end `src=phm-queue by=<surface>` and
 * supersede rows end `src=phm-queue-supersede` with no by=. Anything
 * else on one of the four kinds is off-contract.
 */
const STEER_TAIL = /^(\S+) src=phm-queue by=(\S+)$/;
const LANE_TAIL = /^(\S+) (\S+) to (\S+) src=phm-queue by=(\S+)$/;
const SUPERSEDED_TAIL = /^(\S+) by (\S+) repo=(\S+) src=phm-queue-supersede$/;
const STEER_KINDS = new Set(['QUEUE_TOP', 'QUEUE_DROPPED', 'QUEUE_LANE', 'SUPERSEDED']);
/** The repository cell planSupersede accepts (supersede.ts's own /^[\w.-]+$/ check). */
const REPO_CELL = /^[\w.-]+$/;

const cellText = (value: string, max: number): string =>
  scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** One parsed in-window steer row. */
export interface QueueSteerRow {
  /** ISO instant of the row's localTimestamp stamp. */
  at: string;
  kind: 'top' | 'drop' | 'lane' | 'supersede';
  /** The steered or superseded job id, scrubbed and capped. */
  id: string;
  /** Steer surface ('cli', 'desktop', 'mobile', …) on QUEUE_* rows; absent on SUPERSEDED. */
  by?: string;
  /** QUEUE_LANE only: the row's lane before and after the steer. */
  fromLane?: string;
  toLane?: string;
  /** SUPERSEDED only: the newer cycle id, its repoKey'd repo and shared cycleOf family. */
  newerId?: string;
  repo?: string;
  family?: string;
}

export type QueueSteerCellKind = 'drop' | 'lane' | 'top' | 'supersede' | 'drift';

/** Per-cell recurrence tally over the in-window steer rows. */
export interface QueueSteerCell {
  kind: QueueSteerCellKind;
  /** Stable cell identity hashed into the item id — never counts or timestamps. */
  cellKey: string;
  /** Human label for titles and prompts (already scrubbed/capped). */
  label: string;
  /** In-window rows inside the cell. */
  rows: number;
  /** Distinct UTC days those rows fall on. */
  days: number;
  /** ISO of the earliest in-window row; null when none. */
  firstAt: string | null;
  /** ISO of the latest in-window row; null when none. */
  lastAt: string | null;
  /** Steer surface tally on QUEUE_* cells ('cli'/'desktop'/'mobile' counts); empty on supersede/drift. */
  surfaces: Record<string, number>;
  /** Up to MAX_CELL_SAMPLES distinct job ids, first-seen order. */
  samples: string[];
}

/** The fold's measured evidence; every count is over in-window rows only. */
export interface QueueSteerEvidence {
  /** 'known' when the journal read; the caller returns no items otherwise. */
  state: 'known';
  windowHours: number;
  /** True when the bounded tail dropped older lines — every count is then a lower bound. */
  truncated: boolean;
  /** Contract rows parsed inside the window (all four kinds). */
  steerRows: number;
  /** In-window same-kind rows that failed the pinned grammar. */
  driftRows: number;
  /** Cells that met the recurrence bars, rows descending then kind/key ascending. */
  cells: QueueSteerCell[];
}

interface CellAccum {
  kind: QueueSteerCellKind;
  cellKey: string;
  label: string;
  rows: number;
  days: Set<string>;
  firstAt: string | null;
  lastAt: string | null;
  surfaces: Map<string, number>;
  samples: string[];
}

/** One in-window same-kind row that failed the pinned grammar: stamp plus the scrubbed rest for drift evidence. */
export interface QueueSteerDriftRow {
  at: string;
  /** The row's rest after the kind token, scrubbed and capped. */
  body: string;
}

/** QUEUE_* and SUPERSEDED rows inside the window; off-window stamps, foreign kinds and malformed lines are skipped. Same-kind rows off the pinned grammar return as drift. */
export function parseQueueSteerRows(
  text: string,
  nowMs: number,
  sinceMs: number,
): { rows: QueueSteerRow[]; drift: QueueSteerDriftRow[] } {
  const rows: QueueSteerRow[] = [];
  const drift: QueueSteerDriftRow[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line) continue;
    const m = EVENT_ROW.exec(line);
    if (!m || !STEER_KINDS.has(m[3]!)) continue;
    const stamp = localTimestamp(`${m[1]} ${m[2]}`);
    if (!Number.isFinite(stamp.ms) || stamp.ms > nowMs || stamp.ms < sinceMs) continue;
    const rest = (m[4] ?? '').trim();
    const at = new Date(stamp.ms).toISOString();
    const kind = m[3];
    const offContract = (): void => { drift.push({ at, body: cellText(rest, MAX_SAMPLE_CHARS * 3) }); };
    if (kind === 'SUPERSEDED') {
      const s = SUPERSEDED_TAIL.exec(rest);
      if (!s) { offContract(); continue; }
      const [, id, newer, repo] = s;
      const self = cycleOf(id!), other = cycleOf(newer!);
      // The writer only emits pairs from one cycleOf family; anything else is off-contract.
      if (!self || !other || self.family !== other.family || !REPO_CELL.test(repo!)) { offContract(); continue; }
      rows.push({
        at, kind: 'supersede', id: cellText(id!, MAX_SAMPLE_CHARS), newerId: cellText(newer!, MAX_SAMPLE_CHARS),
        repo: cellText(repo!, 60).toLowerCase(), family: cellText(self.family, 120),
      });
      continue;
    }
    if (kind === 'QUEUE_LANE') {
      const l = LANE_TAIL.exec(rest);
      if (!l) { offContract(); continue; }
      const [, id, from, to, by] = l;
      if (![id, from, to, by].every((t) => TOKEN.test(t!)) || !SURFACE.test(by!)) { offContract(); continue; }
      rows.push({
        at, kind: 'lane', id: cellText(id!, MAX_SAMPLE_CHARS), by: cellText(by!, 60),
        fromLane: cellText(from!, 60), toLane: cellText(to!, 60),
      });
      continue;
    }
    const t = STEER_TAIL.exec(rest);
    if (!t) { offContract(); continue; }
    const [, id, by] = t;
    if (!TOKEN.test(id!) || !SURFACE.test(by!)) { offContract(); continue; }
    rows.push({
      at, kind: kind === 'QUEUE_TOP' ? 'top' : 'drop', id: cellText(id!, MAX_SAMPLE_CHARS), by: cellText(by!, 60),
    });
  }
  return { rows, drift };
}

/** The cell a parsed row tallies into; null only for kinds the fold does not own (unreachable — parse filters). */
function cellOf(row: QueueSteerRow): { kind: QueueSteerCellKind; cellKey: string; label: string } {
  switch (row.kind) {
    case 'drop': {
      const family = cellText(jobKind(row.id), 120) || 'unknown';
      return { kind: 'drop', cellKey: `drop\n${family}`, label: family };
    }
    case 'top': {
      const family = cellText(jobKind(row.id), 120) || 'unknown';
      return { kind: 'top', cellKey: `top\n${family}`, label: family };
    }
    case 'lane': {
      const label = `${cellText(row.fromLane ?? '', 60) || 'unknown'} -> ${cellText(row.toLane ?? '', 60) || 'unknown'}`;
      return { kind: 'lane', cellKey: `lane\n${label}`, label };
    }
    case 'supersede': {
      const repo = cellText(row.repo ?? '', 60).toLowerCase() || 'unknown';
      const family = cellText(row.family ?? '', 120) || 'unknown';
      return { kind: 'supersede', cellKey: `supersede\n${repo}\n${family}`, label: `${family} in ${repo}` };
    }
  }
}

/**
 * Pure: fold the parsed steer rows into per-cell recurrence tallies.
 * `rows` are already window-clipped by parseQueueSteerRows; the fold
 * only groups, applies the recurrence bars and orders the cells.
 */
export function foldQueueSteerEvidence(
  rows: readonly QueueSteerRow[],
  opts: { windowHours?: number; truncated?: boolean; drift?: readonly QueueSteerDriftRow[] } = {},
): QueueSteerEvidence {
  const cells = new Map<string, CellAccum>();
  const ensure = (kind: QueueSteerCellKind, cellKey: string, label: string): CellAccum => {
    const mapKey = `${kind}\n${cellKey}`;
    let cell = cells.get(mapKey);
    if (!cell) {
      cell = { kind, cellKey, label, rows: 0, days: new Set(), firstAt: null, lastAt: null, surfaces: new Map(), samples: [] };
      cells.set(mapKey, cell);
    }
    return cell;
  };
  const stamp = (cell: CellAccum, at: string): void => {
    cell.rows += 1;
    cell.days.add(at.slice(0, 10));
    if (cell.firstAt === null || at < cell.firstAt) cell.firstAt = at;
    if (cell.lastAt === null || at > cell.lastAt) cell.lastAt = at;
  };
  for (const row of rows) {
    const cell = cellOf(row);
    const acc = ensure(cell.kind, cell.cellKey, cell.label);
    stamp(acc, row.at);
    if (row.by !== undefined) acc.surfaces.set(row.by, (acc.surfaces.get(row.by) ?? 0) + 1);
    if (acc.samples.length < MAX_CELL_SAMPLES && !acc.samples.includes(row.id)) acc.samples.push(row.id);
  }
  // Off-grammar same-kind rows are one aggregate cell: the signal is
  // the contract drift itself, not any single malformed body — the
  // quoted samples are the drift bodies so the new shape is visible.
  const drift = opts.drift ?? [];
  if (drift.length > 0) {
    const acc = ensure('drift', 'drift', 'rows outside the pinned grammar');
    for (const row of drift) {
      stamp(acc, row.at);
      if (acc.samples.length < MAX_CELL_SAMPLES && !acc.samples.includes(row.body)) acc.samples.push(row.body);
    }
  }
  const out: QueueSteerCell[] = [...cells.values()]
    .map((cell) => ({
      kind: cell.kind,
      cellKey: cell.cellKey,
      label: cell.label,
      rows: cell.rows,
      days: cell.days.size,
      firstAt: cell.firstAt,
      lastAt: cell.lastAt,
      surfaces: Object.fromEntries([...cell.surfaces.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
      samples: cell.samples,
    }))
    .filter((cell) => cell.rows >= QUEUE_STEER_MIN_ROWS && cell.days >= QUEUE_STEER_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || a.kind.localeCompare(b.kind) || a.cellKey.localeCompare(b.cellKey));
  return {
    state: 'known',
    windowHours: opts.windowHours ?? QUEUE_STEER_WINDOW_HOURS,
    truncated: opts.truncated ?? false,
    steerRows: rows.length,
    driftRows: drift.length,
    cells: out,
  };
}

export interface QueueSteerItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal path override (default: <runsDir>/queue/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default QUEUE_STEER_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in hours (default QUEUE_STEER_WINDOW_HOURS). */
  windowHours?: number;
  /** Newest-bytes bound on the journal tail (default QUEUE_STEER_TAIL_BYTES). */
  dispatchEventsLimit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

const NO_CHANGE = 'If the window has rolled forward, the steering was a one-off cleanup or a deliberate operator decision rather than recurring machinery friction, the producing family or lane hints changed underneath, or the cause lives outside this repository — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the journal, the row-shape authorities and the archive files are named so the session can reproduce them. */
const EVIDENCE = 'The evidence is queue/dispatch-events.log under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the planner-side journal, never the runs-root dispatch-events.log, which is a different stream. steerQueue (src/core/queue/order.ts, behind `phm queue top|lane|drop` and the desktop/mobile queue verbs) appends `QUEUE_TOP|QUEUE_DROPPED <id> src=phm-queue by=<cli|desktop|mobile>` and `QUEUE_LANE <id> <from> to <to> src=phm-queue by=<by>` only after the ready.tsv and router-queue.md rewrite verifies; supersedeQueue --apply (src/core/queue/supersede.ts, `phm queue supersede --apply`) appends `SUPERSEDED <id> by <newer> repo=<repo> src=phm-queue-supersede` per archived older cycle. The drop archive is queue/dropped.tsv, the supersede archive queue/superseded.tsv, and the retired router lines carry SUPERSEDED-BY-<newer> markers.';

function coverageNote(ev: QueueSteerEvidence): string {
  return ev.truncated ? ' The retained journal tail dropped older lines, so the counts are lower bounds.' : '';
}

function surfaceNote(cell: QueueSteerCell): string {
  const parts = Object.entries(cell.surfaces);
  if (!parts.length) return '';
  return ` Surfaces: ${parts.map(([by, n]) => `${by}=${n}`).join(', ')}.`;
}

function sampleNote(cell: QueueSteerCell): string {
  return cell.samples.length ? ` Sample ids: ${cell.samples.map((s) => `'${s}'`).join(', ')}.` : '';
}

function queueSteerPrompt(ev: QueueSteerEvidence, cell: QueueSteerCell): string {
  const span = `inside the ${ev.windowHours}-hour window`;
  switch (cell.kind) {
    case 'drop':
      return [
        `Phantom's work queue keeps needing hand-drops — ${cell.rows} QUEUE_DROPPED rows for job family '${cell.label}' across ${cell.days} UTC days ${span}${coverageNote(ev)}.`,
        '',
        `First ${cell.firstAt ?? 'unrecorded'}; latest ${cell.lastAt ?? 'unrecorded'}.${surfaceNote(cell)}${sampleNote(cell)}`,
        '',
        EVIDENCE,
        '',
        `Find what keeps minting this family and why the queue surface keeps discarding it: the drop archive queue/dropped.tsv records each dropped row, router-queue.md SUPERSEDED-BY markers show what the restocker could not re-add, and the family's producer (planner candidates, the restock queue producer, a recut gate) is where a fix would land. A repeated drop of the same family usually means the minted spec asks for something no executor can run — check the row's needs, tier and lane cells against the market's verdicts in metrics/work-market.jsonl. ${NO_CHANGE}`,
      ].join('\n');
    case 'lane':
      return [
        `Phantom's work queue keeps needing hand re-laning — ${cell.rows} QUEUE_LANE rows moving jobs ${cell.label} across ${cell.days} UTC days ${span}${coverageNote(ev)}.`,
        '',
        `First ${cell.firstAt ?? 'unrecorded'}; latest ${cell.lastAt ?? 'unrecorded'}.${surfaceNote(cell)}${sampleNote(cell)}`,
        '',
        EVIDENCE,
        '',
        `Find why jobs keep being steered ${cell.label}: the lane hint the producer writes (the spec's preferred_lane or the ready row's lane column) disagrees with where the work actually gets claimed. Check metrics/work-market.jsonl lane_override rows and route.explain.jsonl receipts for the same period, and whether the ${cell.label.split(' -> ')[0]} lane's holds or capacity (slots.json, the lane-capacity backlog's own evidence) make it unattractive — the fix may be the hint, the capacity signal, or the producer's lane choice. ${NO_CHANGE}`,
      ].join('\n');
    case 'top':
      return [
        `Phantom's work queue keeps needing hand top-promotions — ${cell.rows} QUEUE_TOP rows for job family '${cell.label}' across ${cell.days} UTC days ${span}${coverageNote(ev)}.`,
        '',
        `First ${cell.firstAt ?? 'unrecorded'}; latest ${cell.lastAt ?? 'unrecorded'}.${surfaceNote(cell)}${sampleNote(cell)}`,
        '',
        EVIDENCE,
        '',
        `Find why this family keeps losing the queue's own ordering: QUEUE_TOP moves a job ahead of everything queued, so recurring promotions of one family mean its priority or tier cell understates what the operator surface keeps choosing. Compare the family's minted priority/tier against the siblings it jumped (readQueueOrder's position report and the router-queue.md ordering) and the producer that sets them. ${NO_CHANGE}`,
      ].join('\n');
    case 'supersede':
      return [
        `Phantom's queue keeps superseding older cycles of '${cell.label}' — ${cell.rows} SUPERSEDED rows across ${cell.days} UTC days ${span}${coverageNote(ev)}.`,
        '',
        `First ${cell.firstAt ?? 'unrecorded'}; latest ${cell.lastAt ?? 'unrecorded'}.${sampleNote(cell)}`,
        '',
        EVIDENCE,
        '',
        `Find why this family keeps re-minting while its older cycles still sit queued: each SUPERSEDED row is one stale copy archived by \`phm queue supersede --apply\`, so recurring churn means the planner or recut producer re-issues the family faster than the supersede sweep runs, or each new cycle is minted while the older is still waiting. Check the family's producer cadence, the supersede sweep's own scheduling, and queue/superseded.tsv for the archived rows' ages. ${NO_CHANGE}`,
      ].join('\n');
    case 'drift':
      return [
        `Phantom's queue steer journal grew ${cell.rows} rows claiming QUEUE_TOP/QUEUE_DROPPED/QUEUE_LANE/SUPERSEDED kinds outside the writers' pinned grammar across ${cell.days} UTC days ${span}${coverageNote(ev)}.`,
        '',
        `First ${cell.firstAt ?? 'unrecorded'}; latest ${cell.lastAt ?? 'unrecorded'}. Bodies: ${cell.samples.map((s) => `'${s}'`).join(', ')}.`,
        '',
        EVIDENCE,
        '',
        `Diff src/core/queue/order.ts and src/core/queue/supersede.ts against the pinned row shapes this fold parses — a writer that grew a field, reordered the trailer or changed the src= marker lands here — or identify the foreign writer emitting the kinds. If the writers changed deliberately, update this fold's grammar to match; if a foreign writer appeared, find it before folding its rows. ${NO_CHANGE}`,
      ].join('\n');
  }
}

const KIND_TITLE: Record<QueueSteerCellKind, string> = {
  drop: 'Recurring hand-drops of queued job family',
  lane: 'Recurring hand re-laning of queued jobs',
  top: 'Recurring hand top-promotions of queued job family',
  supersede: 'Recurring superseded queue cycles of job family',
  drift: 'Queue steer journal rows outside the pinned grammar',
};

function queueSteerItem(cell: QueueSteerCell, prompt: string, repo: string): CloudBacklogItem {
  const label = cellText(cell.label, 80) || 'unknown';
  const title = cell.kind === 'drift'
    ? KIND_TITLE.drift
    : `${KIND_TITLE[cell.kind]}: ${label}`;
  return {
    id: `queue-steer-${sha(`queue-steer:${cell.kind}:${cell.cellKey}`)}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'router-queue',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the planner journal's recurring queue-steer
 * evidence. Total: any read or fold failure yields no items rather
 * than throwing into discovery.
 */
export async function queueSteerBacklogItems(opts: QueueSteerItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? QUEUE_STEER_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, QUEUE_STEER_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, opts.dispatchEventsLimit ?? QUEUE_STEER_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const { rows, drift } = parseQueueSteerRows(tail.text, nowMs, nowMs - windowHours * HOUR_MS);
    const evidence = foldQueueSteerEvidence(rows, { windowHours, truncated: tail.truncated, drift });
    if (evidence.cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? QUEUE_STEER_BACKLOG_MAX_ITEMS, QUEUE_STEER_ITEM_HARD_MAX));
    return evidence.cells.slice(0, limit).map((cell) => queueSteerItem(cell, queueSteerPrompt(evidence, cell), repo));
  } catch {
    return [];
  }
}
