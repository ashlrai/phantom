/**
 * self-supply-backlog.ts — fold the self-supply feeder's per-run
 * supply-gap verdicts into the improvement backlog.
 *
 * Source: the runs-ROOT append-only journal
 * `<runsDir>/dispatch-events.log` — the file contrib/mac/self-supply.py
 * appends `<local 'YYYY-MM-DD HH:MM:SS'> SELF_SUPPLY <lane> free=<n>
 * added=<m>` lines to on every --apply run (a different stream from
 * queue/dispatch-events.log, the planner journal, and from
 * queue/lane-target-changes.log, the TypeScript lane-capacity audit
 * log; dispatchd.py's ev(), restock.py, branch-gardener.py and the
 * worktree pruners share the same runs-root file for their own
 * verdicts).
 *
 * contrib/mac/self-supply.py is the fleet's cron-scheduled lane
 * feeder (the README documents a 0,15,30,45 * * * * crontab; it is installed through
 * the same Security pin path as the other queue scripts). Each run it
 * reads queue/status.json, and for every UNHELD lane whose
 * (target - running - queued) count is positive it asks the feed
 * scripts beside it — recut-feed.py and, when present,
 * salvage-feed.py — for up to that many READY lines, drops ids already
 * in the router queue or the claimed rows, caps the run at --cap (12
 * fleet-wide), and under --apply appends the survivors to
 * router-queue.md while holding queue/ready.lock. For every lane it
 * observed free capacity on it then logs one line:
 *
 *   SELF_SUPPLY <lane> free=<n> added=<m>
 *
 * `free` is the idle slot count the feeder saw (target - running -
 * queued, floored at 0); `added` is how many READY lines actually
 * landed in the queue for that lane after the feed calls, the
 * duplicate drop and the ready.lock re-dedup — so added <= free always
 * holds on a well-formed row. The line is the feeder's own verdict
 * record: it is the only journal trace of how much idle capacity the
 * supply path observed versus how much work it converted into queued
 * lines.
 *
 * Until now the family had no reader: the unfed feed folds the market's
 * own unfed_capacity rows in metrics/work-market.jsonl (lanes the
 * router's choose() left unfed — a routing verdict), gap-proposal folds
 * the autofill gap-harvest's metrics/gap-proposed.jsonl (a different,
 * TypeScript supply path), and supply-doctor reads the drop queue's
 * ingested.tsv for landed-job outcomes — none of them reads the python
 * feeder's SELF_SUPPLY lines, so a feeder that kept seeing idle lanes
 * it could not fill never became work.
 *
 * Honesty rules this feed keeps:
 *  - Read-only, bounded: the journal is read through readLedgerTail at
 *    SELF_SUPPLY_TAIL_BYTES (the same 8 MiB the sibling fleet folds
 *    read this log at); a truncated tail is stated in every prompt as
 *    a lower bound, never hidden.
 *  - Per-lane cells, recurring evidence only: a lane's cell emits only
 *    when its gap observations reach SELF_SUPPLY_MIN_GAP_ROWS recorded
 *    runs AND SELF_SUPPLY_MIN_GAP_SHARE of that lane's supply runs AND
 *    SELF_SUPPLY_MIN_DAYS distinct UTC days inside the window — the
 *    day bar separates a sustained supply gap from one incident and
 *    the share bar keeps an occasionally-underfilled lane (the normal
 *    case when feeds simply have few good candidates) from reading as
 *    a pattern. The feeder's cron cadence means a chronically idle
 *    lane accumulates far more than the row bar in a day, so the share
 *    bar is what makes the cell honest.
 *  - added < free is evidence, not a verdict: the line does not record
 *    WHY the feeder under-filled — the feed scripts may have had no
 *    candidates, every candidate may have been a duplicate already in
 *    the queue, the fleet-wide --cap may have bound the run, or the
 *    free slots may be designed slack the targets do not need filled.
 *    Prompts quote the counts and send the hunt to the feeds' own
 *    evidence (recut-feed/salvage-feed dry-run output, the queue's
 *    duplicate rate, the unfed and queue-gate cells) rather than
 *    asserting a defect.
 *  - Only --apply runs log: dry-run prints JSON to stdout and writes
 *    nothing, so SELF_SUPPLY lines exist only for runs that actually
 *    appended. `added` is the post-lock count — lines a racing writer
 *    claimed between plan and append are already subtracted.
 *  - free > 0 is a precondition of the line: lanes that are held or
 *    have no idle slots log nothing, so a lane's absence is ambiguous
 *    (held vs. fully fed vs. feeder not run) — prompts never claim a
 *    lane was fed, only what its recorded lines show.
 *  - Prefix-scoped drift: only rows opening with the 'SELF_SUPPLY '
 *    family prefix (or the bare token) are this feed's evidence.
 *    Timestamped rows outside it are other feeds' evidence or another
 *    writer's verdicts and are skipped, never counted malformed.
 *    Family rows with an empty body count malformed; family bodies
 *    outside the pinned grammar land in the single
 *    'fleet:unrecognized' drift cell with bounded scrubbed samples —
 *    pinned-writer drift stays visible, never silently classified.
 *  - The log's local wall-time stamps carry no zone; reading them as
 *    UTC keeps every row on one clock — the same convention
 *    queue-gate-backlog.ts and the other dispatch-events.log folds
 *    apply to this journal.
 *  - Fleet machinery only: the journal describes this install's
 *    supply machinery and carries no repo column, so items emit only
 *    when the backlog target's repository name is 'phantom' — the same
 *    last-segment rule the sibling fleet-evidence sources apply. Dedup
 *    is downstream: the item id hashes the lane and cell kind (never
 *    counts or timestamps), so a refresh re-derives the same id while
 *    the pattern persists and a quiet window simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by lane diversity plus the drift cell. */
export const SELF_SUPPLY_MAX_ITEMS = 10;
const SELF_SUPPLY_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const SELF_SUPPLY_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (route-journal, lane-capacity, disk-guard, queue-gate,
 * ready-skip, devin-route, reap-timeout, codex-local-health) read this
 * log at. At the feeder's cron cadence that covers several days of
 * runs; prompts state any truncation as a lower bound.
 */
export const SELF_SUPPLY_TAIL_BYTES = 8 * 1024 * 1024;
/** Gap observations a lane needs inside the window before its cell can emit… */
export const SELF_SUPPLY_MIN_GAP_ROWS = 8;
/** …as at least this share of that lane's recorded supply runs… */
export const SELF_SUPPLY_MIN_GAP_SHARE = 0.5;
/** …all inside this many distinct UTC days. */
export const SELF_SUPPLY_MIN_DAYS = 2;
/** Recorded drift rows the unrecognized cell needs inside the window (the sibling folds' generic row bar). */
export const SELF_SUPPLY_MIN_DRIFT_ROWS = 3;
/** Journal path under the runs dir: the runs-ROOT file self-supply.py and dispatchd.py's ev() append to (never queue/dispatch-events.log, a different stream). */
export const SELF_SUPPLY_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: supply evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct body samples quoted on the unrecognized cell before the remainder is summarized. */
const MAX_CELL_SAMPLES = 3;
/** Per-sample character cap inside a prompt. */
const MAX_SAMPLE_CHARS = 160;
/** Per-lane recorded name cap inside a prompt (the writer's LANE regex bounds it at 63). */
const MAX_LANE_CHARS = 63;

const fieldText = (value: string, max: number): string =>
  scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

export interface SelfSupplyItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default SELF_SUPPLY_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default SELF_SUPPLY_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The cell-forming fill class; 'unrecognized' is the drift bucket. */
export type SelfSupplyKind = 'unfilled' | 'underfilled';
export type SelfSupplyDetail = SelfSupplyKind | 'unrecognized';

export interface SelfSupplyCell {
  /** The lane name on typed cells — 'fleet:unrecognized' on the drift cell. */
  cellKey: string;
  kind: SelfSupplyDetail;
  /** Total recorded SELF_SUPPLY runs folded into the cell's lane. */
  runs: number;
  /** Runs where added === 0 (idle capacity observed, nothing queued). */
  unfilled: number;
  /** Runs where 0 < added < free (partial fill). */
  underfilled: number;
  /** Runs where added >= free (the observed gap fully filled). */
  filled: number;
  /** Summed free slots observed across the lane's runs. */
  freeTotal: number;
  /** Summed lines added across the lane's runs. */
  addedTotal: number;
  /** Largest single-run free count observed. */
  maxFree: number;
  /** Distinct UTC days the lane's rows span inside the window. */
  days: number;
  /** ISO bounds of the lane's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** Up to MAX_CELL_SAMPLES recorded bodies on the drift cell, scrubbed and capped; empty on typed cells. */
  samples: string[];
}

export interface SelfSupplyFold {
  cells: SelfSupplyCell[];
  /**
   * Structurally broken timestamped rows, family rows with an empty
   * body, and rows whose stamp fails the calendar check. Timestamped
   * rows outside the 'SELF_SUPPLY ' family prefix are other feeds'
   * evidence and are never counted here.
   */
  malformedLines: number;
  /** Fleet-wide supply-run tallies across every parsed lane — prompt context for whether a lane's gap is typical. */
  fleetRuns: number;
  fleetFreeTotal: number;
  fleetAddedTotal: number;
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
 * queue-gate-backlog.ts and the other dispatch-events.log folds apply
 * to this journal.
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
/**
 * This feed's family prefix: the writer's line opens 'SELF_SUPPLY
 * <lane> …' — uppercase verb, so it never collides with the
 * lowercase free-form lines (codex-local health, repo priority) the
 * sibling folds own. The bare token 'SELF_SUPPLY' counts as family
 * too (an empty-body corrupt row); 'SELF_SUPPLYfoo' does not — the
 * space (or end-of-line) boundary keeps lookalike prefixes out.
 */
const FAMILY_HEAD = 'SELF_SUPPLY ';
/**
 * The pinned body grammar, anchored, matched against the whole
 * post-timestamp remainder: 'SELF_SUPPLY <lane> free=<n> added=<m>'.
 * The lane is the writer's LANE regex domain ([a-z0-9-], bounded); the
 * counts are the writer's %d renders — captured verbatim as evidence,
 * never validated against a guessed value beyond the integer shape.
 */
const GRAMMAR = /^SELF_SUPPLY ([a-z0-9-]{1,64}) free=(\d+) added=(\d+)$/;

interface ParsedRow {
  ms: number;
  /** 'cell' for the pinned grammar, 'drift' for family bodies outside it. */
  kind: 'cell' | 'drift';
  /** The recorded lane on 'cell' rows; null on drift. */
  lane: string | null;
  /** The recorded free/added counts on 'cell' rows; null on drift. */
  free: number | null;
  added: number | null;
  /** The recorded remainder — kept verbatim (bounded) as drift evidence. */
  body: string;
}

/**
 * Parse one journal line's post-timestamp remainder into a supply row.
 * Returns null when the line is not this feed's evidence at all
 * (every other event and lowercase line belongs to another feed), and
 * a ParsedRow for family rows — typed for the pinned grammar, 'drift'
 * kind for a body outside it. Family rows with an empty body return
 * 'malformed'.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  const isFamily = rest === 'SELF_SUPPLY' || rest.startsWith(FAMILY_HEAD);
  if (!isFamily) return null;
  const body = rest === 'SELF_SUPPLY' ? '' : rest.slice(FAMILY_HEAD.length);
  // A bare family token or a whitespace-only tail is corrupt content —
  // the same malformed accounting the sibling folds apply to empty bodies.
  if (body.trim() === '') return 'malformed';

  const drift = (): ParsedRow =>
    ({ ms, kind: 'drift', lane: null, free: null, added: null, body: rest });

  const m = GRAMMAR.exec(rest);
  if (m === null) return drift();
  return { ms, kind: 'cell', lane: m[1]!, free: Number(m[2]), added: Number(m[3]), body: rest };
}

interface LaneAcc {
  runs: number;
  unfilled: number;
  underfilled: number;
  filled: number;
  freeTotal: number;
  addedTotal: number;
  maxFree: number;
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
}

const newLaneAcc = (): LaneAcc => ({
  runs: 0, unfilled: 0, underfilled: 0, filled: 0,
  freeTotal: 0, addedTotal: 0, maxFree: 0,
  days: new Set(), firstMs: null, lastMs: null,
});

/** Record one parsed supply row against its lane's accumulator and the fleet totals. */
const touchLane = (acc: LaneAcc, ms: number, free: number, added: number): void => {
  acc.runs += 1;
  if (added === 0) acc.unfilled += 1;
  else if (added < free) acc.underfilled += 1;
  else acc.filled += 1;
  acc.freeTotal += free;
  acc.addedTotal += added;
  if (free > acc.maxFree) acc.maxFree = free;
  acc.days.add(dayOfMs(ms));
  acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
  acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
};

function laneCellOf(lane: string, kind: SelfSupplyKind, acc: LaneAcc): SelfSupplyCell {
  return {
    cellKey: `${lane}:${kind}`,
    kind,
    runs: acc.runs,
    unfilled: acc.unfilled,
    underfilled: acc.underfilled,
    filled: acc.filled,
    freeTotal: acc.freeTotal,
    addedTotal: acc.addedTotal,
    maxFree: acc.maxFree,
    days: acc.days.size,
    firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
    lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
    samples: [],
  };
}

function driftCellOf(acc: { rows: number; days: Set<string>; samples: string[]; firstMs: number | null; lastMs: number | null }): SelfSupplyCell {
  return {
    cellKey: 'fleet:unrecognized',
    kind: 'unrecognized',
    runs: acc.rows,
    unfilled: 0,
    underfilled: 0,
    filled: 0,
    freeTotal: 0,
    addedTotal: 0,
    maxFree: 0,
    days: acc.days.size,
    firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
    lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
    samples: acc.samples,
  };
}

/**
 * Pure: fold one journal tail into per-lane supply-gap cells plus the
 * fleet-wide supply tallies and the drift cell. Only family rows
 * inside [nowMs - windowHours, nowMs] count; other event kinds,
 * out-of-window rows and malformed bodies are skipped or counted
 * malformed per the header's rules.
 */
export function foldSelfSupplyEvents(
  text: string,
  nowMs: number,
  windowHours: number,
): SelfSupplyFold {
  const since = nowMs - windowHours * 3_600_000;
  const fold: SelfSupplyFold = {
    cells: [],
    malformedLines: 0,
    fleetRuns: 0,
    fleetFreeTotal: 0,
    fleetAddedTotal: 0,
  };
  const lanes = new Map<string, LaneAcc>();
  const drift = { rows: 0, days: new Set<string>(), samples: [] as string[], firstMs: null as number | null, lastMs: null as number | null };

  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m === null) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) { fold.malformedLines += 1; continue; }
    if (ms < since || ms > nowMs) continue;
    const rest = m[3]!;

    const parsed = parseRow(rest, ms);
    if (parsed === 'malformed') { fold.malformedLines += 1; continue; }
    if (parsed === null) continue;

    if (parsed.kind === 'drift') {
      drift.rows += 1;
      drift.days.add(dayOfMs(ms));
      if (drift.samples.length < MAX_CELL_SAMPLES && !drift.samples.includes(parsed.body)) {
        drift.samples.push(fieldText(parsed.body, MAX_SAMPLE_CHARS));
      }
      drift.firstMs = drift.firstMs === null ? ms : Math.min(drift.firstMs, ms);
      drift.lastMs = drift.lastMs === null ? ms : Math.max(drift.lastMs, ms);
      continue;
    }

    // kind 'cell' rows always carry lane/free/added — 'drift' continued
    // above — so the nullables narrow on the grammar's capture groups.
    const lane = parsed.lane!;
    const free = parsed.free!;
    const added = parsed.added!;
    let acc = lanes.get(lane);
    if (acc === undefined) {
      acc = newLaneAcc();
      lanes.set(lane, acc);
    }
    touchLane(acc, ms, free, added);
    fold.fleetRuns += 1;
    fold.fleetFreeTotal += free;
    fold.fleetAddedTotal += added;
  }

  const cells: SelfSupplyCell[] = [];
  for (const [lane, acc] of lanes.entries()) {
    // The cell's kind is the lane's dominant gap class: total misses
    // (added=0) read sharper than partial fills, so unfilled wins a tie.
    // Emission is decided later by selfSupplyCells — here every lane
    // with any gap observation is folded into its dominant-kind cell.
    const gapRuns = acc.unfilled + acc.underfilled;
    if (gapRuns === 0) continue;
    const kind: SelfSupplyKind = acc.unfilled >= acc.underfilled ? 'unfilled' : 'underfilled';
    cells.push(laneCellOf(lane, kind, acc));
  }
  if (drift.rows > 0) {
    cells.push(driftCellOf(drift));
  }

  fold.cells = cells.sort((a, b) => b.runs - a.runs || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: cells whose recorded supply evidence reaches the recurring
 * bars — the lane's total gap observations (unfilled plus underfilled,
 * regardless of which class dominates the kind label) need enough
 * recorded runs, a large enough share of that lane's supply runs, and
 * enough distinct UTC days (the share bar is what separates a
 * chronically under-fed lane from one that is occasionally short on
 * candidates; gating on the total gap keeps a lane that splits its
 * misses between total and partial fills from falling under both
 * per-class bars). The drift cell emits on the same row/day bars as
 * the sibling folds. Sorted by run count descending — the most
 * persistent patterns first — then day count, then cell key.
 */
export function selfSupplyCells(fold: SelfSupplyFold): SelfSupplyCell[] {
  return fold.cells
    .filter((cell) => {
      if (cell.kind === 'unrecognized') {
        return cell.runs >= SELF_SUPPLY_MIN_DRIFT_ROWS && cell.days >= SELF_SUPPLY_MIN_DAYS;
      }
      const gapRuns = cell.unfilled + cell.underfilled;
      const share = cell.runs === 0 ? 0 : gapRuns / cell.runs;
      return gapRuns >= SELF_SUPPLY_MIN_GAP_ROWS
        && share >= SELF_SUPPLY_MIN_GAP_SHARE
        && cell.days >= SELF_SUPPLY_MIN_DAYS;
    })
    .sort((a, b) => b.runs - a.runs || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/self-supply.py appends to on every --apply run (contrib/mac/dispatchd.py\'s ev(), restock.py, branch-gardener.py and the worktree pruners share the same stream for their own verdicts), a different stream from queue/dispatch-events.log (planner events) and queue/lane-target-changes.log. self-supply.py is the fleet\'s cron-scheduled lane feeder (the contrib/mac README documents a */15 crontab; the installed copy lands through the same Security pin path as the other queue scripts): each run it reads queue/status.json, and for every unheld lane whose (target - running - queued) count is positive it asks the feed scripts beside it — recut-feed.py and, when present, salvage-feed.py — for up to that many READY lines, drops ids already in the router queue or the claimed rows, caps the run at --cap (12 fleet-wide), and under --apply appends the survivors to router-queue.md while holding queue/ready.lock, logging one SELF_SUPPLY <lane> free=<n> added=<m> line per lane it observed free capacity on. free is the idle slot count (target - running - queued, floored at 0); added is how many lines actually landed after the feed calls, the duplicate drop and the ready.lock re-dedup, so added <= free on a well-formed row. Only --apply runs log — dry-run prints JSON and writes nothing.';

const PINNED_NOTE = ' contrib/mac/self-supply.py, recut-feed.py, salvage-feed.py, sync-router-queue.py and the queue scripts they share are pinned ops machinery: a fix there (the feed selection, the --cap bound, the ready.lock protocol, the SELF_SUPPLY line itself) needs Security review and re-pin before install — prefer evidence-backed changes in this repository\'s src/ where the cause lives (the queue producers\' specs and hints, the router weight and outcome folds, the lane-admission and market evidence readers), and document pinned-side findings for the owner rather than working around them.';

const NO_CHANGE = 'If the window has rolled forward, the pattern traced to deliberate operator state (a since-tuned lane target, a since-landed supply or routing repair, a feeder since disabled or re-pinned), this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: SelfSupplyCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function gapText(cell: SelfSupplyCell): string {
  if (cell.kind === 'unrecognized') return '';
  const lane = `'${cell.cellKey.slice(0, cell.cellKey.indexOf(':'))}'`;
  const parts = [
    `${cell.unfilled} run(s) added nothing`,
    `${cell.underfilled} run(s) added fewer lines than the observed gap`,
    `${cell.filled} run(s) filled the observed gap`,
  ];
  const avgFree = cell.runs === 0 ? 0 : cell.freeTotal / cell.runs;
  const avgAdded = cell.runs === 0 ? 0 : cell.addedTotal / cell.runs;
  return ` Lane ${lane}: ${cell.runs} recorded supply run(s) — ${parts.join(', ')}; summed ${cell.freeTotal} free slot(s) observed against ${cell.addedTotal} line(s) added (avg ${avgFree.toFixed(1)} free vs ${avgAdded.toFixed(1)} added per run, max ${cell.maxFree} free in one run).`;
}

function fleetText(fold: SelfSupplyFold, cell: SelfSupplyCell): string {
  if (fold.fleetRuns === 0) return '';
  const laneRuns = cell.kind === 'unrecognized' ? 0 : cell.runs;
  const share = fold.fleetRuns === 0 ? 0 : (laneRuns / fold.fleetRuns) * 100;
  return ` Fleet-wide the window holds ${fold.fleetRuns} recorded supply run(s) with ${fold.fleetFreeTotal} free slot(s) observed against ${fold.fleetAddedTotal} line(s) added${cell.kind === 'unrecognized' ? '' : ` — this lane accounts for ${share.toFixed(1)}% of them`}.`;
}

function samplesText(cell: SelfSupplyCell): string {
  return cell.samples.length === 0 ? '' : ` Recorded body sample(s): ${cell.samples.map((s) => `'${s}'`).join(', ')}.`;
}

/** What each kind means and where to hunt — keyed by kind. */
const KIND_TEXT: Record<SelfSupplyDetail, { what: string; meaning: string; hunt: string }> = {
  unfilled: {
    what: 'self-supply runs that queued nothing into an idle lane',
    meaning: 'the feeder repeatedly observed free capacity on this lane and added zero READY lines — the supply path saw the gap and filled none of it across distinct UTC days',
    hunt: 'decide which side owns the recurring empty fill before changing anything: the feed scripts — run recut-feed.py and salvage-feed.py --dry-run against the same queue and check whether they return candidates at all (a dry feed is a supply problem: nothing worth recutting or salvaging exists, which lives upstream in what the fleet produces); the dedupe — check whether every candidate the feeds returned was already in router-queue.md or the claimed rows (a high duplicate rate means the feeds keep minting ids the queue already holds, a producer problem); the fleet-wide --cap — check whether earlier lanes in the run consumed the 12-line budget before this lane was reached (cap ordering, pinned-side); or designed slack — check whether the lane\'s target simply exceeds the work available and the free slots are intended headroom (queue/status.json targets vs. the lane\'s real sustainable concurrency, the unfed feed\'s cells for whether the market also leaves it unfed). Join metrics/work-market.jsonl unfed_capacity rows for the market-side starvation picture, the queue-gate cells for ready-depth context, and the feeds\' own dry-run JSON for what they would have supplied. If launches keep landing through other paths the lane is fed and the gap is slack — say so with the evidence rather than filing work',
  },
  underfilled: {
    what: 'self-supply runs that only partially filled an idle lane',
    meaning: 'the feeder repeatedly observed free capacity on this lane and added some but fewer READY lines than the gap across distinct UTC days — a chronic partial supply, not a total miss',
    hunt: 'same supply-side hunt as the unfilled cell, one level down: check whether the shortfall is candidate scarcity (the feeds returned fewer good lines than the gap — a supply problem upstream), the fleet-wide --cap binding mid-run (earlier lanes consumed the budget — pinned-side ordering), the per-lane free bound trimming a larger feed result, or designed slack (the target exceeds sustainable concurrency and partial fill is correct). Compare this lane\'s added/free ratio against the fleet-wide totals quoted in the evidence — a lane filled far below the fleet average is the outlier worth fixing; one tracking the average reads as systemic candidate scarcity. Join metrics/work-market.jsonl unfed_capacity rows, the queue-gate depth cells, and the feeds\' dry-run JSON. If the lane keeps launching work the partial fill is slack — report no-change with the evidence',
  },
  unrecognized: {
    what: 'unrecognized SELF_SUPPLY journal rows',
    meaning: 'SELF_SUPPLY-prefixed rows keep landing outside the writer\'s pinned body grammar — pinned-writer drift (a reworded tail, a new emit shape, an added field) or journal corruption the fold refuses to classify',
    hunt: 'read the recorded body samples and diff them against contrib/mac/self-supply.py\'s log_events SELF_SUPPLY <lane> free=<n> added=<m> format — a new legitimate emit shape means the pinned grammar in this feed (and any sibling reader of the journal) needs the new shape added deliberately, never guessed; corruption means the journal writer itself is suspect, which is pinned-side evidence to report',
  },
};

function selfSupplyPrompt(cell: SelfSupplyCell, fold: SelfSupplyFold, lowerBound: boolean): string {
  const text = KIND_TEXT[cell.kind];
  const recurring = cell.kind === 'unrecognized'
    ? `${cell.runs} recorded row(s)`
    : `${cell.runs} recorded supply run(s)`;
  const drift = cell.kind === 'unrecognized'
    ? ' The recorded bodies sit outside the writer\'s pinned grammar — pinned-writer drift or journal corruption, never silently classified.'
    : '';
  const lowerBoundNote = cell.kind === 'unrecognized'
    ? ''
    : ' Each row is one --apply run\'s verdict for this lane — the line logs only lanes the feeder saw free capacity on, so these rows are a lower bound on the lane\'s idle observations (a held or fully-fed lane logs nothing) and say nothing about runs that never happened.';
  const laneName = cell.kind !== 'unrecognized' && cell.cellKey.includes(':')
    ? `'${cell.cellKey.slice(0, cell.cellKey.indexOf(':'))}'`
    : '';
  return [
    `Phantom's self-supply feeder keeps recording '${cell.kind}' supply-gap verdicts${laneName === '' ? '' : ` on lane ${laneName}`} — ${recurring} spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each row is the feeder's own per-run record of observed idle capacity versus queued work: ${text.meaning}.${drift}${lowerBoundNote}${seenText(cell)}${gapText(cell)}${fleetText(fold, cell)}${samplesText(cell)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring ${text.what} before changing anything: ${text.hunt}. Fix what lives here — the queue producers' specs and hints, the router weight and outcome folds, or the lane-admission and market evidence readers themselves. ${PINNED_NOTE}`,
    '',
    `If the window has rolled forward, the pattern traced to deliberate operator state, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const KIND_TITLE: Record<SelfSupplyDetail, string> = {
  unfilled: 'Self-supply keeps seeing idle lane capacity it cannot fill',
  underfilled: 'Self-supply keeps only partially filling an idle lane',
  unrecognized: 'Unrecognized SELF_SUPPLY rows keep landing in the dispatch journal',
};

function selfSupplyItem(cell: SelfSupplyCell, fold: SelfSupplyFold, repo: string, truncated: boolean): CloudBacklogItem {
  const lane = cell.cellKey.includes(':') ? cell.cellKey.slice(0, cell.cellKey.indexOf(':')) : cell.cellKey;
  const title = cell.kind === 'unrecognized'
    ? KIND_TITLE[cell.kind]
    : `${KIND_TITLE[cell.kind]} — ${fieldText(lane, MAX_LANE_CHARS)}`;
  return {
    id: `fleet-self-supply-${sha(`self-supply:${cell.cellKey}`)}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: selfSupplyPrompt(cell, fold, truncated),
    area: 'self-supply',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring self-supply
 * supply-gap cells. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function selfSupplyBacklogItems(opts: SelfSupplyItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? SELF_SUPPLY_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, SELF_SUPPLY_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, SELF_SUPPLY_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldSelfSupplyEvents(tail.text, nowMs, windowHours);
    const cells = selfSupplyCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? SELF_SUPPLY_MAX_ITEMS, SELF_SUPPLY_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => selfSupplyItem(cell, fold, repo, tail.truncated));
  } catch {
    return [];
  }
}
