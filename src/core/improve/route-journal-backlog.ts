/**
 * Dispatchd route journal → self-improvement backlog items.
 *
 * Every dispatchd tick routes each ready row twice: the ready-line
 * hysteresis reconciliation (contrib/mac/dispatchd.py, persisted in
 * queue/route-state.json) and the shared work market's claim-time
 * choose(). Each decision that moved, refused or boosted a route
 * emits one line through ev() to the runs-ROOT
 * <runs>/dispatch-events.log — a different stream from
 * queue/dispatch-events.log (planner events), from
 * metrics/work-market.jsonl (the market_metric route_decision rows
 * unfedBacklogItems folds) and from metrics/jobs.jsonl (the metric()
 * receipts):
 *
 *   YYYY-MM-DD HH:MM:SS ROUTE_STATE_INVALID tick held
 *   YYYY-MM-DD HH:MM:SS ROUTE_HOLD <job> <pool>-><proposed> reason=<reason>
 *   YYYY-MM-DD HH:MM:SS ROUTE <job> <old>-><new>
 *   YYYY-MM-DD HH:MM:SS FLEET_REBALANCE <job> <from>-><lane> (shared market: <reason>)
 *   YYYY-MM-DD HH:MM:SS ROUTE_BOOST <job> <lane> <reason>
 *
 *   - ROUTE_STATE_INVALID — route-state.json failed the pinned
 *     validator's contract (pool lane shape, finite decided_at, finite
 *     moves, boolean assigned/launched), so the tick raised SystemExit
 *     before routing anything: no reaps, no launches, every tick it
 *     fires. The body is the fixed 'tick held' verdict.
 *   - ROUTE_HOLD — route_decision() refused a ready row's proposed
 *     pool change. reason is the hysteresis verdict's closed
 *     vocabulary: 'launched' (the job's launch receipt locks its pool
 *     forever — a proposal for it means job-id reuse or a stale ready
 *     row), 'move_cap' (the job already moved twice inside the rolling
 *     six hours — routing instability), or 'minimum_residency' (the
 *     proposal landed inside the 60-minute damping window — proposal
 *     churn faster than the residency the policy allows).
 *   - ROUTE — the same reconciliation accepted a pool change: the
 *     job's lane actually migrated old->new.
 *   - FLEET_REBALANCE — at claim time work_market.choose() picked a
 *     lane different from the ready row's lane column and dispatchd
 *     rewrote the row. reason is the override record's closed
 *     vocabulary — 'resource_fit' (the hinted lane could run it but
 *     another resource suits the work better),
 *     'preferred_lane_fallback' (the hinted lane could not take it),
 *     'unknown_preference' (preferred_lane names a lane the market
 *     view does not know) — or 'placement_moved' when the row
 *     declared no lane and only its provisional lane column changed.
 *   - ROUTE_BOOST — at claim time the use-it-all waste/pace policy
 *     recorded a tier upgrade for the job (route_state waste_reason,
 *     emitted once per job): 'use-it-all behind pace: <from> -> <to>
 *     (yield policy)' or 'use-it-all <medium|high> waste risk:
 *     <from> -> <to>' — or 'use-it-all <risk> waste risk: pool
 *     preferred' when the risk was noted without a boost.
 *
 * Until now the whole family had no dedicated reader: the friction
 * fold counts ROUTE/ROUTE_HOLD/ROUTE_STATE_INVALID lines blended into
 * one 'wrong-route' score, fleet-controller.jsonl's reroutes array
 * records only the FLEET_REBALANCE job/from/to triples without the
 * market reason, work-market.jsonl's route_decision rows reach
 * unfedBacklogItems (which emits only unknown_preference overrides,
 * unrouted jobs and non-mechanical rejections — resource_fit and
 * preferred_lane_fallback overrides are the market's designed
 * fallback, never a cell), queue/status.json's
 * tier_upgrades_this_tick is a transient per-tick view, and
 * `phm route explain` answers moves-per-hour for a human run. A lane
 * whose jobs kept oscillating into the move cap, a ready supply whose
 * lane hints kept mismatching market capacity, a route-state file
 * that kept killing every tick, and a waste policy that kept
 * upgrading tiers therefore produced recorded routing evidence that
 * never became work. routeJournalBacklogItems carries the same tail
 * into discoverBacklog.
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
 *    dispatch-events.log folds apply), one of the five pinned verbs,
 *    and a body matching that verb's shape — a job id in the fleet
 *    JID shape, lane tokens in the lane-id shape, the literal
 *    'reason='/'(shared market: ' tails, and the fixed 'tick held'
 *    verdict. A timestamped row for one of the five verbs whose body
 *    fails its grammar, or whose reason token sits outside the
 *    pinned vocabulary, lands in that family's 'unrecognized' cell so
 *    pinned-writer drift (a new hysteresis verdict, a new override
 *    reason, a new boost phrasing, a new emit shape) stays visible
 *    instead of bypassing the fold; bodies whose job or lane token
 *    fails its shape, and timestamped rows that fail the event shape,
 *    count malformed, never guessed.
 *  - Recurring means recorded across distinct jobs and days: a typed
 *    cell emits only at ROUTE_JOURNAL_MIN_JOBS distinct job ids
 *    across ROUTE_JOURNAL_MIN_DAYS distinct UTC days inside the
 *    window — a job's route decision re-fires every tick while its
 *    row waits, so distinct jobs are the recurrence measure and one
 *    stuck job cannot inflate it. The 'invalid' and 'unrecognized'
 *    cells carry no reliable job attribution (the invalid body is a
 *    fixed verdict, drift bodies may not parse a job), so they emit
 *    on rows across the same day bar — fleet-level recurrence, stated
 *    plainly.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatch machinery and carries no repo column, so items emit
 *    only when the backlog target's repository name is 'phantom' —
 *    the same last-segment rule the sibling fleet-evidence sources
 *    apply. Dedup is downstream: the item id hashes the cell identity
 *    (family + detail — never counts, lanes, jobs or timestamps), so
 *    a refresh re-derives the same id while the pattern persists and
 *    a quiet window simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by reason x lane-pair x closed-vocabulary diversity. */
export const ROUTE_JOURNAL_MAX_ITEMS = 10;
const ROUTE_JOURNAL_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const ROUTE_JOURNAL_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (reap-timeout, fleet-ctl-violation, devin-route,
 * ready-lock, remap) read this log at. At the observed dispatch cadence
 * that covers several days of ticks; prompts state any truncation as a
 * lower bound.
 */
export const ROUTE_JOURNAL_TAIL_BYTES = 8 * 1024 * 1024;
/** Distinct job ids a typed cell needs inside the window… */
export const ROUTE_JOURNAL_MIN_JOBS = 3;
/** …spread across at least this many distinct UTC days. */
export const ROUTE_JOURNAL_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file dispatchd.py's ev() appends to (never queue/dispatch-events.log, a different stream). */
export const ROUTE_JOURNAL_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: routing evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** The writer's job-id shape (dispatchd.py JID), bounded for the fold. */
const JOB_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** The stricter prompt-safe job-id shape used for quoted examples. */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Lane-id shape the sibling folds apply to this journal's lane tokens. */
const LANE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Example job ids quoted per cell inside one prompt. */
const MAX_EXAMPLE_JOBS = 3;
/** Recorded pair tallies quoted per cell before the remainder is summarized. */
const MAX_PROMPT_PAIRS = 4;
/** Distinct body samples quoted on the unrecognized/invalid cells before the remainder is summarized. */
const MAX_CELL_SAMPLES = 3;
/** Per-sample character cap inside a prompt. */
const MAX_SAMPLE_CHARS = 160;
/** Recorded free-text fields (boost transitions) are unbounded; flatten, scrub and cap before display. */
const MAX_FIELD_CHARS = 60;

const fieldText = (value: string, max: number): string =>
  scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

export interface RouteJournalItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default ROUTE_JOURNAL_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default ROUTE_JOURNAL_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The route journal's event families this feed folds. */
export type RouteJournalFamily = 'hold' | 'move' | 'rebalance' | 'invalid' | 'boost';

export interface RouteJournalTally {
  /** Sanitized recorded text (a lane pair or boost transition). */
  text: string;
  count: number;
}

/** One recurring cell: a detail group of distinct jobs, or a rows-only fleet-level bucket. */
export interface RouteJournalCell {
  /** '<family>:<detail>' — detail is the reason, lane pair, boost class, 'tick-held' or 'unrecognized'. */
  cellKey: string;
  family: RouteJournalFamily;
  /** The recorded detail token; 'unrecognized' for bodies outside the pinned contract. */
  detail: string;
  /** Distinct job ids inside the window — the recurring count on typed cells; parseable-job count on rows-only cells. */
  jobs: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** Total valid rows folded into the cell. */
  rows: number;
  /** Second-dimension tallies (held/moved lane pairs, boost transitions), most frequent first. */
  pairs: RouteJournalTally[];
  /** Up to MAX_EXAMPLE_JOBS prompt-safe job ids. */
  examples: string[];
  /** Up to MAX_CELL_SAMPLES recorded bodies on 'unrecognized' cells, scrubbed and capped; empty on typed cells. */
  samples: string[];
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface RouteJournalFold {
  cells: RouteJournalCell[];
  /** Timestamped rows for the five verbs whose job or lane token failed its shape, plus timestamped rows that fail the event shape. */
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
 * devin-route-backlog.ts and the other dispatch-events.log folds apply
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
/** The writer's verb token — one of the five route-journal kinds, matched exactly (ROUTE never prefix-matches ROUTE_HOLD). */
const VERBS: ReadonlySet<string> = new Set(['ROUTE_STATE_INVALID', 'ROUTE_HOLD', 'ROUTE', 'FLEET_REBALANCE', 'ROUTE_BOOST']);
/** route_decision()'s refusal vocabulary (dispatchd.py): the only reasons ROUTE_HOLD can carry. */
const HOLD_WHY: ReadonlySet<string> = new Set(['launched', 'move_cap', 'minimum_residency']);
/** work_market.choose()'s override reasons plus the placement_moved default: the only reasons FLEET_REBALANCE can carry. */
const REBALANCE_WHY: ReadonlySet<string> = new Set(['resource_fit', 'preferred_lane_fallback', 'unknown_preference', 'placement_moved']);
/** ROUTE_HOLD body: '<job> <pool>-><proposed> reason=<reason>'. */
const HOLD_BODY = /^(\S+) (\S+)->(\S+) reason=(\S+)$/;
/** ROUTE body: '<job> <old>-><new>'. */
const MOVE_BODY = /^(\S+) (\S+)->(\S+)$/;
/** FLEET_REBALANCE body: '<job> <from>-><lane> (shared market: <reason>)'. */
const REBALANCE_BODY = /^(\S+) (\S+)->(\S+) \(shared market: (\S+)\)$/;
/** ROUTE_BOOST body: '<job> <lane> <reason>' — the reason is free text with spaces, kept whole. */
const BOOST_BODY = /^(\S+) (\S+) (.+)$/;
/** waste_boost()'s two reason shapes: 'use-it-all behind pace: …' and 'use-it-all <risk> waste risk: …'. */
const BOOST_PACE = /^use-it-all behind pace: (.*)$/;
const BOOST_WASTE = /^use-it-all (medium|high) waste risk: (.*)$/;

interface ParsedRow {
  ms: number;
  family: RouteJournalFamily;
  /** The cell detail: a pinned reason, a lane pair, a boost class, 'tick-held', or 'unrecognized'. */
  detail: string;
  /** Job id when the body matched the pinned shape; null on shape drift or the job-less invalid verdict. */
  job: string | null;
  /** Second-dimension tally text (lane pair or boost transition); null when the row carries none. */
  pair: string | null;
  /** The recorded body after the verb — kept verbatim (bounded) as drift evidence. */
  body: string;
}

/** Normalize a ROUTE_BOOST reason into its class detail plus the transition tail worth tallying. */
function boostDetail(reason: string): { detail: string; transition: string | null } {
  const pace = BOOST_PACE.exec(reason);
  if (pace !== null) {
    const tail = fieldText(pace[1] ?? '', MAX_FIELD_CHARS);
    return { detail: 'pace', transition: tail === '' ? null : tail };
  }
  const waste = BOOST_WASTE.exec(reason);
  if (waste !== null) {
    const tail = fieldText(waste[2] ?? '', MAX_FIELD_CHARS);
    return { detail: `waste-${waste[1]}`, transition: tail === '' ? null : tail };
  }
  return { detail: 'unrecognized', transition: null };
}

/**
 * Parse one journal line's post-timestamp remainder into a route-journal
 * row. Returns null when the line is not one of the five verbs at all,
 * 'malformed' when it carries a verb but its job or lane token fails the
 * writer's identifier shapes (or the verb carries no body), and a
 * ParsedRow otherwise — typed for the pinned vocabularies, 'unrecognized'
 * for a shaped row whose detail sits outside them or a body outside the
 * grammar.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  const sp = rest.indexOf(' ');
  const verb = sp === -1 ? rest : rest.slice(0, sp);
  if (!VERBS.has(verb)) return null;
  const body = sp === -1 ? '' : rest.slice(sp + 1);
  // A bare verb or a whitespace-only body is corrupt content — the same
  // malformed accounting the sibling folds apply to empty bodies.
  if (body.trim() === '') return 'malformed';

  if (verb === 'ROUTE_STATE_INVALID') {
    // The writer's only emit is the fixed 'tick held' verdict; any other
    // body is pinned-writer drift, kept visible as the family's drift cell.
    return { ms, family: 'invalid', detail: body === 'tick held' ? 'tick-held' : 'unrecognized', job: null, pair: null, body };
  }
  if (verb === 'ROUTE_HOLD') {
    const m = HOLD_BODY.exec(body);
    if (m === null) return { ms, family: 'hold', detail: 'unrecognized', job: null, pair: null, body };
    const [, job, from, to, reason] = m;
    if (!JOB_ID.test(job!) || !LANE.test(from!) || !LANE.test(to!)) return 'malformed';
    return {
      ms, family: 'hold',
      detail: HOLD_WHY.has(reason!) ? reason! : 'unrecognized',
      job: job!, pair: `${from!}->${to!}`, body,
    };
  }
  if (verb === 'ROUTE') {
    const m = MOVE_BODY.exec(body);
    if (m === null) return { ms, family: 'move', detail: 'unrecognized', job: null, pair: null, body };
    const [, job, from, to] = m;
    if (!JOB_ID.test(job!) || !LANE.test(from!) || !LANE.test(to!)) return 'malformed';
    return { ms, family: 'move', detail: `${from!}->${to!}`, job: job!, pair: null, body };
  }
  if (verb === 'FLEET_REBALANCE') {
    const m = REBALANCE_BODY.exec(body);
    if (m === null) return { ms, family: 'rebalance', detail: 'unrecognized', job: null, pair: null, body };
    const [, job, from, to, reason] = m;
    if (!JOB_ID.test(job!) || !LANE.test(from!) || !LANE.test(to!)) return 'malformed';
    return {
      ms, family: 'rebalance',
      detail: REBALANCE_WHY.has(reason!) ? reason! : 'unrecognized',
      job: job!, pair: `${from!}->${to!}`, body,
    };
  }
  // ROUTE_BOOST — '<job> <lane> <reason>'; the reason tail is free text.
  const m = BOOST_BODY.exec(body);
  if (m === null) return { ms, family: 'boost', detail: 'unrecognized', job: null, pair: null, body };
  const [, job, lane, reason] = m;
  if (!JOB_ID.test(job!) || !LANE.test(lane!)) return 'malformed';
  const cls = boostDetail(reason!);
  return { ms, family: 'boost', detail: cls.detail, job: job!, pair: cls.transition, body };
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

function pairsOf(map: Map<string, number>): RouteJournalTally[] {
  return [...map.entries()]
    .map(([text, count]) => ({ text: fieldText(text, MAX_FIELD_CHARS), count }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, MAX_PROMPT_PAIRS);
}

/**
 * Pure: fold one journal tail into per-detail route cells. Only rows for
 * the five verbs inside [nowMs - windowHours, nowMs] count; other event
 * kinds, out-of-window rows and malformed bodies are skipped.
 */
export function foldRouteJournalEvents(text: string, nowMs: number, windowHours: number): RouteJournalFold {
  const since = nowMs - windowHours * 3_600_000;
  const fold: RouteJournalFold = { cells: [], malformedLines: 0 };
  const typed = new Map<string, Acc>();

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

    const key = `${parsed.family}:${parsed.detail}`;
    let acc = typed.get(key);
    if (acc === undefined) {
      acc = newAcc();
      typed.set(key, acc);
    }
    touch(acc, parsed.ms, parsed.job, parsed.pair, parsed.body, parsed.detail === 'unrecognized');
  }

  fold.cells = [...typed.entries()].map(([key, acc]) => {
    const sep = key.indexOf(':');
    return {
      cellKey: key,
      family: key.slice(0, sep) as RouteJournalFamily,
      detail: key.slice(sep + 1),
      jobs: acc.jobs.size,
      days: acc.days.size,
      rows: acc.rows,
      pairs: pairsOf(acc.pairs),
      examples: acc.examples,
      samples: acc.samples,
      firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
      lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
    };
  }).sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/** A cell's recurrence measure is rows when it cannot attribute jobs reliably. */
const rowsOnly = (cell: RouteJournalCell): boolean =>
  cell.family === 'invalid' || cell.detail === 'unrecognized';

/**
 * Pure: cells whose recorded route evidence reaches the recurring bars —
 * typed cells need enough distinct jobs across enough distinct UTC days;
 * the invalid and unrecognized cells need enough recorded rows across the
 * same day bar (the invalid body is a fixed verdict with no job, and a
 * drift body may not parse one — rows are their recurrence measure).
 * Sorted by row count descending — the most persistent patterns first —
 * then day count, then cell key.
 */
export function routeJournalCells(fold: RouteJournalFold): RouteJournalCell[] {
  return fold.cells
    .filter((cell) => rowsOnly(cell)
      ? cell.rows >= ROUTE_JOURNAL_MIN_JOBS && cell.days >= ROUTE_JOURNAL_MIN_DAYS
      : cell.jobs >= ROUTE_JOURNAL_MIN_JOBS && cell.days >= ROUTE_JOURNAL_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/dispatchd.py\'s ev() writes each tick (contrib/mac/restock.py, branch-gardener.py and the worktree pruners share the stream for their own verdicts), a different stream from queue/dispatch-events.log (planner events: LEADER, GUARDIAN, AUTOAUTHOR), from metrics/work-market.jsonl (the market_metric route_decision rows unfedBacklogItems folds — it emits only unknown_preference overrides, unrouted jobs and non-mechanical rejections, never the resource_fit/preferred_lane_fallback override cells or the hysteresis damping this journal records) and from metrics/jobs.jsonl (the metric() receipts — claim rows carry lane_hint/lane_override/lane_hint_blocked_by for the market\'s choice, not the hysteresis verdicts or the waste-boost records). In the tick, route_decision() reconciles each ready row\'s proposed pool against the persisted queue/route-state.json hysteresis record — 60-minute residency, two moves per six hours, launched pools locked forever — emitting ROUTE_HOLD <job> <pool>-><proposed> reason=<launched|move_cap|minimum_residency> on refusal or ROUTE <job> <old>-><new> on an accepted move, then work_market.choose() picks the claim lane and a differing ready lane column earns FLEET_REBALANCE <job> <from>-><lane> (shared market: <resource_fit|preferred_lane_fallback|unknown_preference|placement_moved>), while the use-it-all waste/pace policy\'s first waste_reason record per job emits ROUTE_BOOST <job> <lane> <reason>; a route-state.json that fails the pinned validator kills the whole tick with ROUTE_STATE_INVALID tick held. The router, the hysteresis constants, the market chooser, the boost policy and the ev() call are pinned, Security-reviewed ops machinery in contrib/mac that agents never edit live.';

const PINNED_NOTE = ' contrib/mac/dispatchd.py, contrib/mac/work_market.py and contrib/mac/launch_precheck.py are pinned dispatcher machinery: a fix there needs Security review and re-pin before install — prefer evidence-backed changes in this repository\'s src/ where the cause lives (the queue producers\' lane hints and specs, the ready-row writers, the route-state readers, the backlog and router folds), and document pinned-side findings for the owner rather than working around them.';

const NO_CHANGE = 'If the window has rolled forward, the pattern traced to deliberate operator state (a lane held or re-scoped on purpose, a maintenance window, a since-landed route-state repair or producer fix), this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: RouteJournalCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function examplesText(cell: RouteJournalCell): string {
  return cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.join(', ')}.`;
}

function pairsText(cell: RouteJournalCell): string {
  if (cell.pairs.length === 0) return '';
  const shown = cell.pairs.slice(0, MAX_PROMPT_PAIRS)
    .map((t) => `'${t.text}' (${t.count})`).join(', ');
  const more = cell.pairs.length > MAX_PROMPT_PAIRS ? ' (and more)' : '';
  return ` Lane moves recorded: ${shown}${more}.`;
}

function samplesText(cell: RouteJournalCell): string {
  return cell.samples.length === 0 ? '' : ` Recorded body sample(s): ${cell.samples.map((s) => `'${s}'`).join(', ')}.`;
}

/** What each typed detail means and where to hunt — keyed '<family>:<detail>'. */
const DETAIL_TEXT: Record<string, { what: string; meaning: string; hunt: string }> = {
  'hold:launched': {
    what: 'launched-pool holds',
    meaning: 'ready rows keep proposing pool changes for jobs whose launch receipt already locked their pool — hysteresis refuses every proposal forever by design, so recurrence means job ids are being reused for new work or stale ready supply keeps naming already-launched jobs',
    hunt: 'which producers keep minting ready rows that collide with launched job ids — join the example job ids against metrics/jobs.jsonl launch/finish rows and queue/route-state.json receipts: a job id with an old launch receipt being re-queued is the signature, and the fix lives in this repository\'s queue producers (job-id derivation, ready-row lifecycle) or the retirement path that should have dropped the stale row',
  },
  'hold:move_cap': {
    what: 'move-cap holds',
    meaning: 'jobs keep hitting the two-moves-per-six-hours hysteresis cap — the market keeps proposing lane changes faster than the damping policy allows, i.e. routing instability where jobs oscillate between pools',
    hunt: 'why the same jobs keep getting re-proposed onto different pools — read the named jobs\' route-state.json receipts for their moves history, then check whether the proposals come from ready-row lane-column churn (restock rewrites, queue_reroute receipts, market re-decisions in metrics/work-market.jsonl) or from capacity signals that keep flipping (lane holds, quota walls, posture changes in the fleet-controller ledger). Fix what lives here: the hint producers or the evidence readers; pinned-side causes are findings to report',
  },
  'hold:minimum_residency': {
    what: 'minimum-residency holds',
    meaning: 'pool-change proposals keep landing inside the 60-minute residency window — the ready lane column churns faster than the damping period the hysteresis policy requires, so proposals are being generated and refused every tick',
    hunt: 'which writer keeps rewriting ready rows\' lane columns inside the residency window — compare queue/ready.tsv lane hints against queue/route-state.json decided_at stamps and metrics/work-market.jsonl queue_reroute receipts for the named jobs; recurring churn inside the window means a producer (restock, router-queue sync, the Leader\'s reroute pass) is fighting the hysteresis the pinned dispatcher applies. Fix the producer in this repository or report the pinned-side cause',
  },
  'rebalance:resource_fit': {
    what: 'resource-fit overrides',
    meaning: 'the market keeps overriding ready lane hints because it judges another resource a better fit for the work — the declared preferred_lane is servable but outranked on fit',
    hunt: 'whether the overrides cluster on one work_class or lane pair (the recorded lane-move tallies name them) and whether the fit ranking inputs in metrics/work-market.jsonl route_decision rows justify them — recurring overrides mean producers\' lane hints systematically disagree with the market\'s fit model; fix the hint emission or the fit evidence in this repository, and report pinned-side ranking causes',
  },
  'rebalance:preferred_lane_fallback': {
    what: 'preferred-lane fallbacks',
    meaning: 'the market keeps overriding preferred_lane hints because the hinted lane could not take the job — preferred_lane_blocked_by codes in the route_decision rows name the refusing clauses (saturated, held, quota and friends)',
    hunt: 'join metrics/work-market.jsonl route_decision rows for the named jobs and read their override.preferred_lane_blocked_by codes — a single blocking code recurring means one lane\'s capacity or hold state systematically strands hinted work (fix the hint producers to stop naming it, or the lane evidence if the block is wrong); many codes means hint vocabulary drifted from what the market can serve',
  },
  'rebalance:unknown_preference': {
    what: 'unknown-preference overrides',
    meaning: 'preferred_lane keeps naming lanes the market view does not know — the hint vocabulary is drifting from the lane names the market advertises',
    hunt: 'diff the recorded from->to lane pairs against the live lane set (queue/slots.json keys, models.json families): a renamed or retired lane still named by producers is the classic cause — find which hint writer in this repository emits the stale name and fix it there; a market that stopped advertising a live lane is pinned-side evidence to report',
  },
  'rebalance:placement_moved': {
    what: 'placement moves',
    meaning: 'ready rows that declared no lane keep getting their provisional lane column moved at claim — the market assigns first-runnable lanes where the row carried only a placeholder',
    hunt: 'whether the moved rows recur on one repo, tier or spec shape (the claim rows\' lane_override field in metrics/jobs.jsonl joins the same verdict) — recurring placement moves on rows that should have declared a lane mean producers stopped emitting lane hints; rows that legitimately declare none make this the market working as designed, in which case report no-change with the evidence',
  },
  'invalid:tick-held': {
    what: 'route-state-invalid tick kills',
    meaning: 'route-state.json keeps failing the pinned validator — dispatchd raises SystemExit before routing on every tick the file stays corrupt, so the whole fleet stalls (no reaps, no launches) while every journal stays silent',
    hunt: 'read queue/route-state.json under the runs dir and find the offending receipt — a pool outside the lane shape, a non-finite decided_at or moves entry, or a non-boolean assigned/launched flag — then find which writer produced it (dispatchd itself, a hand edit, or another slots/route-state writer outside the ready.lock discipline). Repairing the file is ops-side; the durable fix is whatever let an off-contract receipt persist — report pinned-side findings rather than editing the live state from a session',
  },
  'boost:pace': {
    what: 'behind-pace tier boosts',
    meaning: 'the use-it-all policy keeps upgrading work->frontier at launch because fresh evidence reads the lane behind pace — the fleet is spending frontier capacity to burn subscription windows that would otherwise go unused',
    hunt: 'whether the boosts cluster on one lane or recur across the fleet, and whether the pace projection (use-it-all.v1 evidence behind the boost) is measuring real underperformance — recurring boosts are the policy working as designed unless the boosted jobs keep failing or the projection is stale; check the named jobs\' finish rows in metrics/jobs.jsonl for whether the frontier tier actually helped. A projection that fires on evidence it should not is pinned-side — report it',
  },
  'boost:waste-medium': {
    what: 'medium waste-risk boosts',
    meaning: 'the use-it-all policy keeps recording medium waste-risk tier upgrades at launch — subscription windows projected to waste capacity without the spend',
    hunt: 'the same question as pace boosts, keyed on the recorded transition tallies: whether waste-medium upgrades cluster on lanes whose windows keep wasting, and whether the upgraded jobs\' outcomes in metrics/jobs.jsonl justify the spend. Designed behavior unless the projection misfires — report pinned-side causes',
  },
  'boost:waste-high': {
    what: 'high waste-risk boosts',
    meaning: 'the use-it-all policy keeps recording high waste-risk tier upgrades at launch — the strongest waste signal the projection emits',
    hunt: 'high waste risk recurring means windows are projected to waste badly without spend — check the recorded transitions and the named jobs\' outcomes; if the projection keeps firing high on lanes that then waste anyway, the policy is not working and that is pinned-side evidence to report with the receipts attached',
  },
};

/** Family-level fallbacks for details without a typed entry (move pairs, unrecognized drift). */
const FAMILY_TEXT: Record<RouteJournalFamily, { what: string; meaning: (cell: RouteJournalCell) => string; hunt: string }> = {
  hold: {
    what: 'route hysteresis holds',
    meaning: (cell) => `hysteresis keeps refusing ready-row pool proposals — ${cell.rows} recorded '${cell.detail}' verdicts`,
    hunt: 'read queue/route-state.json receipts for the named jobs and the proposing lane columns in queue/ready.tsv — the hold reason names which damping rule fires (launched lock, move cap, residency window) and the fix is whichever producer or evidence source keeps generating proposals the policy must refuse',
  },
  move: {
    what: 'accepted route moves',
    meaning: (cell) => `hysteresis keeps accepting pool changes '${cell.detail}' — jobs are actually migrating lanes`,
    hunt: 'recurring same-direction moves mean the from-lane keeps degrading or the to-lane keeps gaining — join metrics/jobs.jsonl finish rows for the named jobs on both lanes (empty finishes, launch deaths, quota walls) and the fleet-controller ledger\'s shed/hold records; a lane that keeps losing jobs to one destination is the finding, and whether the migration is warranted is decided by the outcome evidence, not the move count',
  },
  rebalance: {
    what: 'market lane overrides',
    meaning: (cell) => `the market keeps overriding ready lane columns — ${cell.rows} recorded '${cell.detail}' verdicts`,
    hunt: 'the override reason names why the hinted lane lost — read the matching route_decision rows\' preferred_lane_blocked_by codes and ranking_inputs in metrics/work-market.jsonl, and the claim rows\' lane_override/lane_hint_blocked_by in metrics/jobs.jsonl; recurring overrides on one reason mean producers\' hints systematically mismatch market capacity or fit',
  },
  invalid: {
    what: 'route-state-invalid verdicts',
    meaning: (cell) => `route-state.json keeps failing validation — ${cell.rows} recorded '${cell.detail}' verdicts across the window`,
    hunt: 'read queue/route-state.json and find the receipt that fails the pinned contract (pool lane shape, finite decided_at/moves, boolean flags); the file is rewritten whole each tick so the corrupt entry names its writer — dispatchd itself under pinned rules should never produce one, so suspect a hand edit or an outside writer; repair is ops-side, the recurrence is the finding',
  },
  boost: {
    what: 'use-it-all tier boosts',
    meaning: (cell) => `the waste/pace policy keeps recording tier upgrades — ${cell.rows} recorded '${cell.detail}' verdicts`,
    hunt: 'the transition tallies name which tier upgrades recur — check the named jobs\' launch and finish rows in metrics/jobs.jsonl for whether the boosted tier produced held merges or empty finishes, and whether the use-it-all projection firing is measuring real window waste; designed policy unless the outcomes say otherwise — pinned-side projection faults are report-only findings',
  },
};

function detailText(cell: RouteJournalCell): { what: string; meaning: string; hunt: string } {
  const typed = DETAIL_TEXT[cell.cellKey];
  if (typed !== undefined) return typed;
  const fam = FAMILY_TEXT[cell.family];
  return { what: fam.what, meaning: fam.meaning(cell), hunt: fam.hunt };
}

function routeJournalPrompt(cell: RouteJournalCell, lowerBound: boolean): string {
  const text = detailText(cell);
  const recurring = cell.detail === 'unrecognized' || cell.family === 'invalid'
    ? `${cell.rows} recorded row(s)`
    : `${cell.jobs} distinct job(s) across ${cell.rows} row(s)`;
  const drift = cell.detail === 'unrecognized'
    ? ' The recorded detail sits outside the writer\'s pinned vocabulary or grammar — pinned-writer drift or journal corruption, never silently classified.'
    : '';
  return [
    `Phantom's dispatcher keeps recording route-journal '${cell.detail}' rows — ${recurring} spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each row is dispatchd's own record of where a ready job's lane or tier landed and why: ${text.meaning}.${drift}${seenText(cell)}${pairsText(cell)}${examplesText(cell)}${samplesText(cell)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring ${text.what} before changing anything: ${text.hunt}. Fix what lives here — the ready-row producers' lane hints and specs, the queue writers, the route-state and work-market evidence readers, or the backlog folds themselves. ${PINNED_NOTE}`,
    '',
    `If the window has rolled forward, the pattern traced to deliberate operator state, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const FAMILY_TITLE: Record<RouteJournalFamily, string> = {
  hold: 'Route hysteresis keeps holding ready-row pool proposals',
  move: 'Route hysteresis keeps migrating job lanes',
  rebalance: 'The work market keeps overriding ready lane columns',
  invalid: 'Route-state corruption keeps killing dispatcher ticks',
  boost: 'The use-it-all policy keeps boosting job tiers',
};

function routeJournalItem(cell: RouteJournalCell, repo: string, truncated: boolean): CloudBacklogItem {
  const title = cell.detail === 'unrecognized'
    ? `${FAMILY_TITLE[cell.family]} — unrecognized '${cell.family}' rows`.slice(0, MAX_TITLE_CHARS)
    : `${FAMILY_TITLE[cell.family]} (${cell.detail})`.slice(0, MAX_TITLE_CHARS);
  return {
    id: `fleet-route-journal-${sha(`route-journal:${cell.cellKey}`)}`,
    title,
    prompt: routeJournalPrompt(cell, truncated),
    area: 'route-journal',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring route cells.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function routeJournalBacklogItems(opts: RouteJournalItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? ROUTE_JOURNAL_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, ROUTE_JOURNAL_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, ROUTE_JOURNAL_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldRouteJournalEvents(tail.text, nowMs, windowHours);
    const cells = routeJournalCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? ROUTE_JOURNAL_MAX_ITEMS, ROUTE_JOURNAL_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => routeJournalItem(cell, repo, tail.truncated));
  } catch {
    return [];
  }
}
