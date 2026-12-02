/**
 * Dispatchd lane-capacity journal → self-improvement backlog items.
 *
 * Every dispatchd tick adjusts each lane's concurrency target through
 * slots.json's W.set_target and, whenever the target actually moves,
 * records the verdict as one SLOTS line through ev() to the runs-ROOT
 * <runs>/dispatch-events.log — a different stream from
 * queue/dispatch-events.log (planner events), from
 * queue/lane-target-changes.log (the TypeScript lane-capacity writers'
 * audit log — setLaneTarget, placeLaneHold, releaseLaneHold; dispatchd's
 * own Python-side adjustments leave NO audit line there) and from
 * queue/slots.json (current state only, no history):
 *
 *   YYYY-MM-DD HH:MM:SS SLOTS <lane> <old>-><new> paced (pool=<pool> need=$<need>/h)
 *   YYYY-MM-DD HH:MM:SS SLOTS <lane> <old>-><new> <kind> seen (<job>)
 *   YYYY-MM-DD HH:MM:SS SLOTS <lane> <old>-><new> (free=<pct>% swap=<gb>G)
 *   YYYY-MM-DD HH:MM:SS SLOTS devin <old>-><new> step-down (<n> of last <m> without PR)
 *   YYYY-MM-DD HH:MM:SS SLOTS <lane> <old>-><new> disk gate halve
 *
 *   - paced — the claude-api lane's target comes from the credit burn
 *     plan (claude-api.py pace --json via api_pace()), not memory
 *     pressure; the line carries the pool and need-usd-per-hour the
 *     plan reported. A pace probe failure returns target 0 held, so a
 *     recurring paced stream can be budget churn OR a probe that keeps
 *     zeroing the lane.
 *   - <kind> seen — ratelimited() found a fresh worker-log error line
 *     matching one of the closed classes (rate_limit, usage_limit —
 *     model_capacity lands MODEL_CAPACITY_SEEN and credits_exhausted
 *     lands LANE_HOLD instead, so only these two reach a SLOTS halve)
 *     and the lane's target halved to max(floor, target//2). Each
 *     (job, class) pair records once ever through its .seen marker, so
 *     every row is a distinct job's fresh limit evidence.
 *   - (free=…% swap=…G) — the recovery ramp: running >= target with
 *     queue depth, disk gate green, load gate clear and no shed, the
 *     target steps +2 after RAISE_GAP. The ramp is the designed
 *     recovery direction — like the concurrency ledger's 'raise
 *     headroom' rows it is context on a throttling cell, never a cell
 *     of its own, but recurring ramps beside recurring halvings are
 *     the oscillation signature.
 *   - devin step-down — more than DEVIN_STEP.max_non_pr (3) of the
 *     lane's last 10 finish rows were empty or lacked a publish URL,
 *     so the target steps down by DEVIN_STEP.step (2) to the floor of
 *     6, once per new finish.
 *   - disk gate halve — the autopilot lane_disk_gate reading crossed
 *     into 'halve' (compact.lanes.halve_below_gb, default 35 GB free),
 *     halving every non-claude-api lane target once per transition.
 *
 * Until now the whole family had no reader that folded it into work:
 * lane-target-changes.log covers only the TypeScript writers (its own
 * header states dispatchd's slots.json-direct adjustments leave no
 * audit line), slots.json carries only the current target, the
 * friction fold counts LANE_HOLD/MODEL_CAPACITY_SEEN/PARKED/ROUTE*
 * lines but never parses SLOTS, the concurrency ledger's
 * {"event":"concurrency"} rows record only the fleet-wide AIMD cap —
 * not per-lane targets — and the tick-cost/fleet-tick-wall reports
 * read dispatchd.log's tick wall lines, a different journal. A lane
 * whose target kept getting halved by provider rate limits, whose
 * devin seat kept stepping down on non-PR finishes, whose targets
 * kept halving on disk-gate crossings, and a claude-api pace
 * projection that kept moving the lane therefore produced recorded
 * capacity evidence that never became work.
 * laneCapacityBacklogItems carries the same tail into discoverBacklog.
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
 *    dispatch-events.log folds apply), the SLOTS verb, and a body
 *    matching one of the five pinned shapes — lane tokens in the
 *    lane-id shape, '<int>-><int>' transitions, the literal
 *    'paced ('/' seen ('/' (free='/' step-down ('/' disk gate halve'
 *    tails, the closed seen-kind vocabulary and the literal 'devin'
 *    lane on step-down rows. A timestamped SLOTS row whose lane or
 *    job token fails its shape, or whose body is empty, counts
 *    malformed; a body outside all five grammars or carrying an
 *    off-vocabulary seen kind lands in the family's 'unrecognized'
 *    drift cell so pinned-writer drift stays visible instead of
 *    bypassing the fold; timestamped rows that fail the event shape
 *    count malformed, never guessed. Non-SLOTS verbs are other feeds'
 *    evidence and are skipped entirely.
 *  - Recurring means recorded across days, with the recurrence
 *    measure matched to the attribution the row carries: the two
 *    seen-kind cells emit only at LANE_CAPACITY_MIN_JOBS distinct
 *    job ids across LANE_CAPACITY_MIN_DAYS distinct UTC days (each
 *    row is one job's fresh limit evidence, so distinct jobs are the
 *    recurrence measure), while the lane-level details — paced,
 *    devin-step, disk-halve — and the unrecognized drift cell carry
 *    no reliable job attribution and emit on
 *    LANE_CAPACITY_MIN_ROWS recorded rows across the same day bar.
 *    Every cell-forming emit is guarded by a real target change in
 *    the writer, so rows are genuine state transitions, never
 *    re-fires of one decision; the ramp emit is the one unguarded
 *    call site (a target already at its bound still records an
 *    'X->X' ramp), which is safe precisely because ramp rows fold as
 *    context only and never form a cell.
 *  - The recovery ramp never forms a cell: '(free=…% swap=…G)' rows
 *    fold into a per-lane ramp tally quoted as context on that
 *    lane's throttling cells — designed recovery is not adverse
 *    evidence on its own.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatch machinery and carries no repo column, so items emit
 *    only when the backlog target's repository name is 'phantom' —
 *    the same last-segment rule the sibling fleet-evidence sources
 *    apply. Dedup is downstream: the item id hashes the cell identity
 *    (lane + detail — never counts, transitions, jobs or timestamps),
 *    so a refresh re-derives the same id while the pattern persists
 *    and a quiet window simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by lane x detail diversity. */
export const LANE_CAPACITY_MAX_ITEMS = 10;
const LANE_CAPACITY_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const LANE_CAPACITY_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (route-journal, ready-lock, remap, devin-route,
 * reap-timeout) read this log at. At the observed dispatch cadence
 * that covers several days of ticks; prompts state any truncation as a
 * lower bound.
 */
export const LANE_CAPACITY_TAIL_BYTES = 8 * 1024 * 1024;
/** Distinct job ids a seen-kind cell needs inside the window… */
export const LANE_CAPACITY_MIN_JOBS = 3;
/** …and lane-level details and the drift cell need this many recorded rows… */
export const LANE_CAPACITY_MIN_ROWS = 3;
/** …all inside this many distinct UTC days. */
export const LANE_CAPACITY_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file dispatchd.py's ev() appends to (never queue/dispatch-events.log, a different stream). */
export const LANE_CAPACITY_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: capacity evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** The stricter prompt-safe job-id shape used for quoted examples. */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Job-id shape the sibling folds apply to this journal's job tokens. */
const JOB_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** Lane-id shape the sibling folds apply to this journal's lane tokens. */
const LANE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Example job ids quoted per cell inside one prompt. */
const MAX_EXAMPLE_JOBS = 3;
/** Recorded transition tallies quoted per cell before the remainder is summarized. */
const MAX_PROMPT_PAIRS = 4;
/** Distinct body samples quoted on the unrecognized cell before the remainder is summarized. */
const MAX_CELL_SAMPLES = 3;
/** Per-sample character cap inside a prompt. */
const MAX_SAMPLE_CHARS = 160;
/** Recorded free-text fields are unbounded; flatten, scrub and cap before display. */
const MAX_FIELD_CHARS = 60;

const fieldText = (value: string, max: number): string =>
  scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

export interface LaneCapacityItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default LANE_CAPACITY_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default LANE_CAPACITY_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The capacity details this feed folds; 'ramp' rows fold as context and never form a cell. */
export type LaneCapacityDetail = 'paced' | 'rate-limit' | 'usage-limit' | 'devin-step' | 'disk-halve' | 'unrecognized';

export interface LaneCapacityTally {
  /** Sanitized recorded text (a '<from>-><to>' transition). */
  text: string;
  count: number;
}

/** One recurring cell: a (lane, detail) group of job-attributed or lane-level rows, or the drift bucket. */
export interface LaneCapacityCell {
  /** '<lane>:<detail>' — or 'fleet:unrecognized' for bodies outside the pinned contract. */
  cellKey: string;
  /** The recorded lane token; null on the fleet-level drift cell. */
  lane: string | null;
  detail: LaneCapacityDetail;
  /** Distinct job ids inside the window — the recurring count on seen-kind cells; 0 on lane-level cells. */
  jobs: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** Total valid rows folded into the cell. */
  rows: number;
  /** In-window recovery-ramp rows for this lane — designed-recovery context, never cell evidence. */
  ramps: number;
  /** Second-dimension tallies ('<from>-><to>' transitions), most frequent first. */
  pairs: LaneCapacityTally[];
  /** Up to MAX_EXAMPLE_JOBS prompt-safe job ids (seen-kind cells only). */
  examples: string[];
  /** Up to MAX_CELL_SAMPLES recorded bodies on the unrecognized cell, scrubbed and capped; empty on typed cells. */
  samples: string[];
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface LaneCapacityFold {
  cells: LaneCapacityCell[];
  /** Timestamped SLOTS rows whose lane or job token failed its shape, plus timestamped rows that fail the event shape. */
  malformedLines: number;
  /** In-window recovery-ramp rows per lane — designed-recovery context tallies, never cell evidence. */
  laneRamps: Map<string, number>;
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
 * route-journal-backlog.ts and the other dispatch-events.log folds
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
/** The writer's verb token — only SLOTS rows fold; every other kind is another feed's evidence. */
const VERB = 'SLOTS';
/** ratelimited()'s classes that reach a SLOTS halve: credits_exhausted lands LANE_HOLD, model_capacity lands MODEL_CAPACITY_SEEN. */
const SEEN_KINDS: ReadonlySet<string> = new Set(['rate_limit', 'usage_limit']);
/** paced body: '<lane> <from>-><to> paced (pool=<pool> need=$<need>/h)' — the parenthetical is display context, kept loose. */
const PACED_BODY = /^(\S+) (\d+)->(\d+) paced \(.*\)$/;
/** seen body: '<lane> <from>-><to> <kind> seen (<job>)'. */
const SEEN_BODY = /^(\S+) (\d+)->(\d+) (\S+) seen \((\S+)\)$/;
/** ramp body: '<lane> <from>-><to> (free=<pct>% swap=<gb>G)' — the recovery direction, context only. */
const RAMP_BODY = /^(\S+) (\d+)->(\d+) \(free=\S+% swap=\S+G\)$/;
/** devin-step body: 'devin <from>-><to> step-down (<n> of last <m> without PR)' — the lane token is the literal 'devin'. */
const DEVIN_STEP_BODY = /^devin (\d+)->(\d+) step-down \(\d+ of last \d+ without PR\)$/;
/** disk-halve body: '<lane> <from>-><to> disk gate halve'. */
const DISK_HALVE_BODY = /^(\S+) (\d+)->(\d+) disk gate halve$/;

/** The cell-forming details; 'ramp' parses for context and 'unrecognized' is the drift bucket. */
type CellDetail = Exclude<LaneCapacityDetail, 'unrecognized'>;

interface ParsedRow {
  ms: number;
  kind: 'cell' | 'ramp' | 'drift';
  /** The cell detail for 'cell' rows; 'ramp' for recovery rows; 'unrecognized' for drift. */
  detail: CellDetail | 'ramp' | 'unrecognized';
  /** Lane token when the grammar carried one (always set on cell rows; set on ramp rows when shaped). */
  lane: string | null;
  /** '<from>-><to>' transition for pair tallies; null on drift. */
  pair: string | null;
  /** Job id on seen-kind rows; null elsewhere. */
  job: string | null;
  /** The recorded body after the verb — kept verbatim (bounded) as drift evidence. */
  body: string;
}

/**
 * Parse one journal line's post-timestamp remainder into a capacity row.
 * Returns null when the line is not a SLOTS row at all, 'malformed' when
 * the SLOTS body is empty or a token inside a matched grammar fails its
 * shape, and a ParsedRow otherwise — typed for the pinned grammars,
 * 'unrecognized' detail for a body outside all five.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  const sp = rest.indexOf(' ');
  const verb = sp === -1 ? rest : rest.slice(0, sp);
  if (verb !== VERB) return null;
  const body = sp === -1 ? '' : rest.slice(sp + 1);
  // A bare verb or a whitespace-only body is corrupt content — the same
  // malformed accounting the sibling folds apply to empty bodies.
  if (body.trim() === '') return 'malformed';

  const drift = (lane: string | null = null): ParsedRow =>
    ({ ms, kind: 'drift', detail: 'unrecognized', lane, pair: null, job: null, body });

  // devin step-down: 'devin <from>-><to> step-down (<n> of last <m> without PR)'.
  const step = DEVIN_STEP_BODY.exec(body);
  if (step !== null) {
    return { ms, kind: 'cell', detail: 'devin-step', lane: 'devin', pair: `${step[1]}->${step[2]}`, job: null, body };
  }

  // The four lane-led grammars share '<lane> <from>-><to> <tail>'.
  const paced = PACED_BODY.exec(body);
  if (paced !== null) {
    const [, lane, from, to] = paced;
    if (!LANE.test(lane!)) return 'malformed';
    return { ms, kind: 'cell', detail: 'paced', lane: lane!, pair: `${from}->${to}`, job: null, body };
  }

  const seen = SEEN_BODY.exec(body);
  if (seen !== null) {
    const [, lane, from, to, kindToken, job] = seen;
    if (!LANE.test(lane!)) return 'malformed';
    if (!JOB_ID.test(job!)) return 'malformed';
    // An off-vocabulary seen kind is pinned-writer drift, kept visible
    // rather than silently classified into a throttle class it is not.
    if (!SEEN_KINDS.has(kindToken!)) return drift(lane!);
    return {
      ms, kind: 'cell',
      detail: kindToken === 'rate_limit' ? 'rate-limit' : 'usage-limit',
      lane: lane!, pair: `${from}->${to}`, job: job!, body,
    };
  }

  const ramp = RAMP_BODY.exec(body);
  if (ramp !== null) {
    const [, lane, from, to] = ramp;
    if (!LANE.test(lane!)) return 'malformed';
    return { ms, kind: 'ramp', detail: 'ramp', lane: lane!, pair: `${from}->${to}`, job: null, body };
  }

  const halve = DISK_HALVE_BODY.exec(body);
  if (halve !== null) {
    const [, lane, from, to] = halve;
    if (!LANE.test(lane!)) return 'malformed';
    return { ms, kind: 'cell', detail: 'disk-halve', lane: lane!, pair: `${from}->${to}`, job: null, body };
  }

  return drift();
}

interface Acc {
  jobs: Set<string>;
  days: Set<string>;
  rows: number;
  pairs: Map<string, number>;
  examples: string[];
  samples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

const newAcc = (): Acc => ({
  jobs: new Set(), days: new Set(), rows: 0, pairs: new Map(),
  examples: [], samples: [], firstMs: null, lastMs: null,
});

/** Record one row: bump tallies, keep bounded distinct samples/examples, track the UTC day and time bounds. */
const touch = (acc: Acc, ms: number, job: string | null, pair: string | null, body: string, keepSample: boolean): void => {
  acc.rows += 1;
  acc.days.add(dayOfMs(ms));
  if (job !== null) acc.jobs.add(job);
  if (pair !== null) acc.pairs.set(pair, (acc.pairs.get(pair) ?? 0) + 1);
  if (keepSample && acc.samples.length < MAX_CELL_SAMPLES && !acc.samples.includes(body)) {
    acc.samples.push(body === '' ? '(none)' : fieldText(body, MAX_SAMPLE_CHARS));
  }
  if (job !== null && SAFE_JOB_ID.test(job) && acc.examples.length < MAX_EXAMPLE_JOBS && !acc.examples.includes(job)) {
    acc.examples.push(job);
  }
  acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
  acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
};

function pairsOf(map: Map<string, number>): LaneCapacityTally[] {
  return [...map.entries()]
    .map(([text, count]) => ({ text: fieldText(text, MAX_FIELD_CHARS), count }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, MAX_PROMPT_PAIRS);
}

/**
 * Pure: fold one journal tail into per-(lane, detail) capacity cells.
 * Only SLOTS rows inside [nowMs - windowHours, nowMs] count; other event
 * kinds, out-of-window rows and malformed bodies are skipped. Recovery
 * ramp rows accumulate into the returned laneRamps map — context for the
 * throttling cells, never cells of their own.
 */
export function foldLaneCapacityEvents(
  text: string,
  nowMs: number,
  windowHours: number,
): LaneCapacityFold {
  const since = nowMs - windowHours * 3_600_000;
  const fold: LaneCapacityFold = { cells: [], malformedLines: 0, laneRamps: new Map() };
  const typed = new Map<string, Acc>();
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

    if (parsed.kind === 'ramp') {
      if (parsed.lane !== null) fold.laneRamps.set(parsed.lane, (fold.laneRamps.get(parsed.lane) ?? 0) + 1);
      continue;
    }
    if (parsed.kind === 'drift') {
      touch(drift, parsed.ms, null, null, parsed.body, true);
      continue;
    }

    const key = `${parsed.lane}:${parsed.detail}`;
    let acc = typed.get(key);
    if (acc === undefined) {
      acc = newAcc();
      typed.set(key, acc);
    }
    touch(acc, parsed.ms, parsed.job, parsed.pair, parsed.body, false);
  }

  const cells: LaneCapacityCell[] = [];
  for (const [key, acc] of typed.entries()) {
    const sep = key.indexOf(':');
    const lane = key.slice(0, sep);
    cells.push({
      cellKey: key,
      lane,
      detail: key.slice(sep + 1) as CellDetail,
      jobs: acc.jobs.size,
      days: acc.days.size,
      rows: acc.rows,
      ramps: fold.laneRamps.get(lane) ?? 0,
      pairs: pairsOf(acc.pairs),
      examples: acc.examples,
      samples: [],
      firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
      lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
    });
  }
  if (drift.rows > 0) {
    cells.push({
      cellKey: 'fleet:unrecognized',
      lane: null,
      detail: 'unrecognized',
      jobs: drift.jobs.size,
      days: drift.days.size,
      rows: drift.rows,
      ramps: 0,
      pairs: pairsOf(drift.pairs),
      examples: drift.examples,
      samples: drift.samples,
      firstSeen: drift.firstMs === null ? null : new Date(drift.firstMs).toISOString(),
      lastSeen: drift.lastMs === null ? null : new Date(drift.lastMs).toISOString(),
    });
  }

  fold.cells = cells.sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/** The seen-kind details carry a job id per row: distinct jobs are their recurrence measure. */
const jobAttributed = (detail: LaneCapacityDetail): boolean =>
  detail === 'rate-limit' || detail === 'usage-limit';

/**
 * Pure: cells whose recorded capacity evidence reaches the recurring bars —
 * seen-kind cells need enough distinct jobs across enough distinct UTC
 * days; lane-level details and the drift cell need enough recorded rows
 * across the same day bar (they carry no reliable job attribution — rows
 * are their recurrence measure). Sorted by row count descending — the
 * most persistent patterns first — then day count, then cell key.
 */
export function laneCapacityCells(fold: LaneCapacityFold): LaneCapacityCell[] {
  return fold.cells
    .filter((cell) => jobAttributed(cell.detail)
      ? cell.jobs >= LANE_CAPACITY_MIN_JOBS && cell.days >= LANE_CAPACITY_MIN_DAYS
      : cell.rows >= LANE_CAPACITY_MIN_ROWS && cell.days >= LANE_CAPACITY_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/dispatchd.py\'s ev() writes each tick (contrib/mac/restock.py, branch-gardener.py and the worktree pruners share the stream for their own verdicts), a different stream from queue/dispatch-events.log (planner events: LEADER, GUARDIAN, AUTOAUTHOR, QUEUE_* steers), from queue/lane-target-changes.log (the TypeScript lane-capacity writers\' audit log — dispatchd\'s own set_target adjustments leave no line there by design), from queue/slots.json (current per-lane target/held/floor/ceiling state, no history) and from metrics/jobs.jsonl (the metric() receipts — the fleet-wide {"event":"concurrency"} AIMD cap rows concurrencyCapBacklogItems folds are a different scope than these per-lane target moves). In the adapt phase each lane\'s target moves through W.set_target and a real change emits one SLOTS line: claude-api\'s target comes from the claude-api.py pace credit-burn plan (paced, with pool and need-$ fields), a fresh worker-log rate_limit or usage_limit classification halves the lane to max(floor, target//2) (model_capacity lands MODEL_CAPACITY_SEEN and credits_exhausted lands LANE_HOLD on sibling folds), the free-memory/swap recovery path steps +2 after RAISE_GAP ((free=…% swap=…G), the designed recovery direction this feed counts as context only), a devin lane whose last-10 finishes keep lacking PRs steps down by 2 to floor 6 (step-down), and an autopilot lane_disk_gate reading of \'halve\' halves every non-claude-api target once per transition (disk gate halve). The slot targets, floors, ceilings, RAISE_GAP, DEVIN_STEP constants, ratelimited() classes, the pace probe and the ev() call are pinned, Security-reviewed ops machinery in contrib/mac that agents never edit live.';

const PINNED_NOTE = ' contrib/mac/dispatchd.py, contrib/mac/concurrency.py and contrib/mac/launch_precheck.py are pinned dispatcher machinery: a fix there needs Security review and re-pin before install — prefer evidence-backed changes in this repository\'s src/ where the cause lives (the queue producers\' lane hints and specs, the ready-row writers, the router weight and outcome folds, the lane-capacity evidence readers), and document pinned-side findings for the owner rather than working around them.';

const NO_CHANGE = 'If the window has rolled forward, the pattern traced to deliberate operator state (a lane retuned or held on purpose, a maintenance window, a since-landed pace-probe or disk-gate repair), this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: LaneCapacityCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function examplesText(cell: LaneCapacityCell): string {
  return cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.join(', ')}.`;
}

function pairsText(cell: LaneCapacityCell): string {
  if (cell.pairs.length === 0) return '';
  const shown = cell.pairs.slice(0, MAX_PROMPT_PAIRS)
    .map((t) => `'${t.text}' (${t.count})`).join(', ');
  const more = cell.pairs.length > MAX_PROMPT_PAIRS ? ' (and more)' : '';
  return ` Target transitions recorded: ${shown}${more}.`;
}

function rampsText(cell: LaneCapacityCell): string {
  return cell.ramps === 0
    ? ''
    : ` The same lane recorded ${cell.ramps} recovery ramp(s) (+2 steps) inside the window — designed recovery, quoted as context: recurring ramps beside recurring throttling cuts are the oscillation signature.`;
}

function samplesText(cell: LaneCapacityCell): string {
  return cell.samples.length === 0 ? '' : ` Recorded body sample(s): ${cell.samples.map((s) => `'${s}'`).join(', ')}.`;
}

/** What each detail means and where to hunt — keyed by detail, lane-agnostic. */
const DETAIL_TEXT: Record<Exclude<LaneCapacityDetail, 'unrecognized'>, { what: string; meaning: string; hunt: string }> = {
  'rate-limit': {
    what: 'provider rate-limit throttling',
    meaning: 'fresh worker-log rate_limit classifications keep halving the lane\'s concurrency target — provider 429 evidence recurring across distinct jobs means the lane\'s current models/seat keep hitting rate limits faster than the target recovers',
    hunt: 'join the example job ids against metrics/jobs.jsonl finish rows and the worker logs the ratelimited() scan read — confirm the 429 evidence is real and recurring rather than one bad log window, then check whether the router weight evidence (src/core/improve/router-weights-backlog.ts\'s fold, phm router outcomes) already prices this lane\'s throttling and whether producers\' lane hints keep feeding it work it cannot sustain. A lane that should take less work is a routing/hint fix in this repository; a seat that should take more is pinned-side evidence to report',
  },
  'usage-limit': {
    what: 'subscription usage-limit throttling',
    meaning: 'fresh worker-log usage_limit classifications keep halving the lane\'s concurrency target — the lane\'s included quota keeps saturating inside its window, so the dispatcher keeps cutting capacity it cannot use',
    hunt: 'check the lane\'s quota evidence — queue/budget-overrides.json usage verdicts, the usage readings folds (usageReadingsBacklogItems, usageLiveAlertsBacklogItems) and the wall scanners\' USAGE_LIMIT_SEEN/AUTH_FAILURE_SEEN rows the backoff-containment fold owns — and whether the market\'s route_decision rows in metrics/work-market.jsonl keep routing work onto a lane whose window is spent. Recurring halving on a quota-bound lane is designed backpressure unless the quota math or the hints are wrong — fix what lives here, report pinned-side causes',
  },
  'devin-step': {
    what: 'devin non-PR step-downs',
    meaning: 'the devin lane keeps recording step-downs — more than 3 of its last 10 finish rows were empty or lacked a publish URL, so the dispatcher keeps cutting its target toward the floor of 6',
    hunt: 'read the devin lane\'s recent finish rows in metrics/jobs.jsonl — empty finishes, missing publish URLs, launch deaths — and compare with the trajectory projection\'s per-backend outcome tallies (trajectoryBackendBacklogItems) and the devin preferred-lane scope refusals sibling fold (devinRouteBacklogItems): recurring step-downs mean the seat keeps being fed work it cannot land, so check whether producers\' devin hints or the market\'s devin eligibility keep mismatching the seat\'s real yield. Fix the hint/evidence side in this repository; pinned-side seat causes are report-only findings',
  },
  'disk-halve': {
    what: 'disk-gate lane halvings',
    meaning: 'the autopilot lane_disk_gate reading keeps crossing into \'halve\' and halving every non-claude-api lane target — free disk keeps dropping under compact.lanes.halve_below_gb (default 35 GB) often enough to re-fire the transition',
    hunt: 'cross-reference the sibling disk evidence — queue/disk-growth.json, queue/host-disk-samples.json and queue/disk-growth-history.json through diskBacklogItems\'s freeze-line fold, and the disk-sweep journal diskSweepBacklogItems owns — to learn whether the crossings are a real disk trend (reclaim work: disk-maint classes, worktree retirements) or a threshold/config mismatch (the halve line vs the measured operating point). The SLOTS halvings are the capacity consequence; the disk trend is the cause — fix the cause in this repository where it lives',
  },
  'paced': {
    what: 'claude-api pace churn',
    meaning: 'the claude-api lane\'s credit-burn pace plan keeps moving its slot target — the pool/need fields on each row name the plan\'s own accounting, and a probe failure returns target 0 held so recurring paced rows can be budget churn OR a pace probe that keeps zeroing the lane',
    hunt: 'read the lane\'s pace evidence — queue/budget-overrides.json usage verdicts for the lane, the api_pace probe\'s claude-api.py pace --json inputs (credit windows, pool balances) and the SLOTS rows\' recorded pool/need transitions: target moves tracking real burn-plan changes are designed pacing, while repeated moves to 0 or erratic up/down churn mean the projection or its inputs are unstable. Check whether the pace target fights the lane\'s actual launch yield in metrics/jobs.jsonl; fix the evidence side here, report pinned-side probe causes',
  },
};

const DRIFT_TEXT = {
  what: 'unrecognized SLOTS rows',
  meaning: 'SLOTS rows keep landing outside the writer\'s five pinned body grammars — pinned-writer drift (a new emit shape, a new seen kind, a reworded tail) or journal corruption the fold refuses to classify',
  hunt: 'read the recorded body samples and diff them against contrib/mac/dispatchd.py\'s five ev("SLOTS …") call sites — a new legitimate emit shape means the pinned grammar list in this feed (and any sibling reader of the journal) needs the new shape added deliberately, never guessed; corruption means the journal writer itself is suspect, which is pinned-side evidence to report',
};

function detailText(cell: LaneCapacityCell): { what: string; meaning: string; hunt: string } {
  if (cell.detail === 'unrecognized') return DRIFT_TEXT;
  return DETAIL_TEXT[cell.detail];
}

function laneCapacityPrompt(cell: LaneCapacityCell, lowerBound: boolean): string {
  const text = detailText(cell);
  const recurring = cell.detail === 'unrecognized'
    ? `${cell.rows} recorded row(s)`
    : jobAttributed(cell.detail)
      ? `${cell.jobs} distinct job(s) across ${cell.rows} row(s)`
      : `${cell.rows} recorded row(s)`;
  const scope = cell.lane === null ? 'the fleet' : `lane '${cell.lane}'`;
  const drift = cell.detail === 'unrecognized'
    ? ' The recorded bodies sit outside the writer\'s pinned grammar or vocabulary — pinned-writer drift or journal corruption, never silently classified.'
    : '';
  return [
    `Phantom's dispatcher keeps recording lane-capacity '${cell.detail}' rows for ${scope} — ${recurring} spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each row is dispatchd's own record of a real slot-target move: ${text.meaning}.${drift}${seenText(cell)}${pairsText(cell)}${rampsText(cell)}${examplesText(cell)}${samplesText(cell)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring ${text.what} before changing anything: ${text.hunt}. Fix what lives here — the ready-row producers' lane hints and specs, the queue writers, the router weight and outcome folds, or the capacity evidence readers themselves. ${PINNED_NOTE}`,
    '',
    `If the window has rolled forward, the pattern traced to deliberate operator state, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const DETAIL_TITLE: Record<Exclude<LaneCapacityDetail, 'unrecognized'>, string> = {
  'rate-limit': 'Provider rate limits keep halving a lane\'s slot target',
  'usage-limit': 'Subscription usage limits keep halving a lane\'s slot target',
  'devin-step': 'The devin lane keeps stepping down on non-PR finishes',
  'disk-halve': 'Disk-gate crossings keep halving lane slot targets',
  'paced': 'The claude-api pace plan keeps moving its slot target',
};

function laneCapacityItem(cell: LaneCapacityCell, repo: string, truncated: boolean): CloudBacklogItem {
  const title = cell.detail === 'unrecognized'
    ? 'Unrecognized SLOTS rows keep landing in the dispatch journal'.slice(0, MAX_TITLE_CHARS)
    : `${DETAIL_TITLE[cell.detail]} — ${cell.lane}`.slice(0, MAX_TITLE_CHARS);
  return {
    id: `fleet-lane-capacity-${sha(`lane-capacity:${cell.cellKey}`)}`,
    title,
    prompt: laneCapacityPrompt(cell, truncated),
    area: 'lane-capacity',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring lane-capacity
 * cells. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function laneCapacityBacklogItems(opts: LaneCapacityItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? LANE_CAPACITY_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, LANE_CAPACITY_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, LANE_CAPACITY_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldLaneCapacityEvents(tail.text, nowMs, windowHours);
    const cells = laneCapacityCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? LANE_CAPACITY_MAX_ITEMS, LANE_CAPACITY_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => laneCapacityItem(cell, repo, tail.truncated));
  } catch {
    return [];
  }
}
