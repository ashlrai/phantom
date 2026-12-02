/**
 * Devin preferred-lane scope refusals → self-improvement backlog items.
 *
 * In dispatchd's claim loop (contrib/mac/dispatchd.py), after
 * work_market.choose picks a lane for a ready row whose task envelope
 * spec carries `preferred_lane: "devin"` and the choice is not devin,
 * the dispatcher recomputes batch_sessions.devin_route(repo, size,
 * BS_CFG) — the batch-session Devin scope policy — and when it returns
 * a refusal reason emits one line through ev() to the runs-ROOT
 * <runs>/dispatch-events.log:
 *
 *   YYYY-MM-DD HH:MM:SS DEVIN_ROUTE <job> <why> -> <lane>
 *
 * `<why>` is devin_route's closed refusal vocabulary: 'repo-not-eligible'
 * (the job's repo is outside devin.eligible_repos in the live
 * batch-sessions.json — default ["phantom"]) or 'size-not-sm' (the
 * _size_hint envelope `size<=N` is absent — math.inf maps to None — or
 * above devin.sm_max_lines — default 100). `<lane>` is the lane the
 * shared market actually claimed the job onto.
 *
 * The same `why` also marks the devin entry unavailable=
 * 'devin_scope_unavailable' while the market view is built, but the
 * market's own accounting (metrics/work-market.jsonl route_decision
 * rows, unfedBacklogItems' unfed-capacity fold) records only that
 * lane-level reason code — never which job, which refusal clause, or
 * where the refused work landed. The claim row's lane_override field
 * covers market placement moves, not this scope verdict. Until now the
 * DEVIN_ROUTE line had no reader at all: a fleet whose producers kept
 * minting devin-preferring envelopes for repos devin cannot take, or
 * for jobs with no size<=N hint (which devin_route refuses as
 * size-not-sm by contract), paid a market re-route on every claim
 * while the preference/scope mismatch stayed invisible. Recurring
 * refusals are exactly the self-improvement evidence this backlog
 * exists for: either the hint vocabulary keeps naming a seat its own
 * scope policy refuses, or the eligibility/size configuration drifted
 * from what producers assume.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-root dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and
 *    no network is touched. A missing, unreadable or oversized-tail-
 *    miss yields no items. The candidate-order trap applies: the
 *    planner-side queue/dispatch-events.log is a DIFFERENT stream —
 *    this feed reads the runs-root file dispatchd.py's ev() appends
 *    to, never the queue candidate.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (the log's local
 *    wall time read as UTC, the same convention the sibling
 *    dispatch-events.log folds apply), the DEVIN_ROUTE verb, a body of
 *    the pinned '<job> <why> -> <lane>' shape with a job id in the
 *    fleet JID shape and a landing lane in the lane-id shape. A
 *    timestamped DEVIN_ROUTE row whose body fails the shape — or
 *    whose why token sits outside the pinned refusal vocabulary —
 *    lands in the 'unrecognized' cell so pinned-writer drift (a new
 *    devin_route reason, a new emit shape) stays visible instead of
 *    bypassing the fold; bodies whose job or lane token fails its
 *    shape, and timestamped rows that fail the event shape, count
 *    malformed, never guessed.
 *  - Recurring means recorded across distinct jobs and days: a typed
 *    cell emits only at DEVIN_ROUTE_MIN_JOBS distinct job ids across
 *    DEVIN_ROUTE_MIN_DAYS distinct UTC days inside the window — a job
 *    claims once per launch attempt, so distinct jobs are the
 *    recurrence measure and requeues cannot inflate it. The
 *    unrecognized drift cell cannot always attribute a job (a body
 *    outside the grammar has no reliable job position), so it emits
 *    on rows across the same day bar — drift volume, stated plainly.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatch machinery and carries no repository column, so items
 *    emit only when the backlog target's repository name is
 *    'phantom' — the same last-segment rule the sibling
 *    fleet-evidence sources apply. Dedup is downstream: the item id
 *    hashes the cell identity (the refusal reason or 'unrecognized' —
 *    never counts, lanes, jobs or timestamps), so a refresh re-derives
 *    the same id while the mismatch persists and a quiet window simply
 *    stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; cells are bounded by reason x closed-vocabulary diversity. */
export const DEVIN_ROUTE_MAX_ITEMS = 8;
const DEVIN_ROUTE_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const DEVIN_ROUTE_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (reap-timeout, fleet-ctl-violation, ready-lock, remap)
 * read this log at. At the observed dispatch cadence that covers
 * several days of ticks; prompts state any truncation as a lower
 * bound.
 */
export const DEVIN_ROUTE_TAIL_BYTES = 8 * 1024 * 1024;
/** Distinct job ids (typed cells) or recorded rows (drift cell) a cell needs inside the window… */
export const DEVIN_ROUTE_MIN_JOBS = 3;
/** …spread across at least this many distinct UTC days. */
export const DEVIN_ROUTE_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file dispatchd.py's ev() appends to (never queue/dispatch-events.log, a different stream). */
export const DEVIN_ROUTE_EVENTS_RELATIVE = 'dispatch-events.log';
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
/** Recorded landing-lane tallies quoted per cell before the remainder is summarized. */
const MAX_PROMPT_TALLIES = 4;
/** Distinct body samples quoted on the unrecognized cell before the remainder is summarized. */
const MAX_CELL_SAMPLES = 3;
/** Per-sample character cap inside a prompt. */
const MAX_SAMPLE_CHARS = 160;

export interface DevinRouteItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default DEVIN_ROUTE_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default DEVIN_ROUTE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The refusal reasons devin_route's contract carries, plus the drift bucket. */
export type DevinRouteKind = 'repo-not-eligible' | 'size-not-sm' | 'unrecognized';

export interface DevinRouteTally {
  /** Sanitized recorded text (a landing lane label). */
  text: string;
  count: number;
}

/** One recurring cell: a refusal-reason group of distinct jobs, or the drift bucket. */
export interface DevinRouteCell {
  /** 'why:<reason>' for typed cells; 'unrecognized' for the drift bucket. */
  cellKey: string;
  /** The refusal clause the writer recorded; 'unrecognized' for bodies outside the pinned contract. */
  kind: DevinRouteKind;
  /** Distinct job ids inside the window — the recurring count on typed cells; parseable-job count on the drift cell. */
  jobs: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** Total valid rows folded into the cell. */
  rows: number;
  /** Recorded landing-lane labels, most frequent first (capped at MAX_PROMPT_TALLIES). */
  lanes: DevinRouteTally[];
  /** Up to MAX_EXAMPLE_JOBS prompt-safe job ids. */
  examples: string[];
  /** Up to MAX_CELL_SAMPLES recorded bodies on the drift cell, scrubbed and capped; empty on typed cells. */
  samples: string[];
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface DevinRouteFold {
  cells: DevinRouteCell[];
  /** Timestamped DEVIN_ROUTE rows whose job or lane token failed its shape. */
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
 * reap-timeout-backlog.ts and the other dispatch-events.log folds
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
const VERB = 'DEVIN_ROUTE ';
/** The writer's pinned body shape: '<job> <why> -> <lane>' — why is one non-space token, the arrow is literal. */
const BODY = /^(\S+) (\S+) -> (\S+)$/;
/** devin_route's refusal vocabulary (batch_sessions.py), mirrored from the pinned writer. */
const PINNED_WHY: ReadonlySet<string> = new Set(['repo-not-eligible', 'size-not-sm']);

interface ParsedRow {
  ms: number;
  kind: DevinRouteKind;
  /** Job id when the body matched the pinned shape; null on shape drift. */
  job: string | null;
  /** The raw why token on shaped rows; null on shape drift. */
  why: string | null;
  /** The landing lane on shaped rows; null on shape drift. */
  lane: string | null;
  /** The recorded body after the verb — kept verbatim (bounded) as drift evidence. */
  body: string;
}

/**
 * Parse one journal line's post-timestamp remainder into a devin-route
 * row. Returns null when the line is not a DEVIN_ROUTE event at all,
 * 'malformed' when it carries the verb but its job or lane token fails
 * the writer's identifier shapes, and a ParsedRow otherwise — typed
 * for the two pinned refusal reasons, 'unrecognized' for a shaped row
 * whose why sits outside the vocabulary or a body outside the grammar.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  // The verb is a single token; 'DEVIN_ROUTEX' or 'DEVIN_ROUTE-FOO' are
  // different event kinds, while a bare 'DEVIN_ROUTE' carries the verb
  // with no body — corrupt content, counted malformed like the sibling
  // folds' empty-body rows.
  if (rest !== 'DEVIN_ROUTE' && !rest.startsWith(VERB)) return null;
  const body = rest.slice(VERB.length);
  if (body === '') return 'malformed';
  const m = BODY.exec(body);
  if (m === null) {
    // Contract drift: the verb fired with a body outside the pinned
    // '<job> <why> -> <lane>' grammar — visible as its own cell, never
    // silently dropped and never guessed into a known reason.
    return { ms, kind: 'unrecognized', job: null, why: null, lane: null, body };
  }
  const [, job, why, lane] = m;
  if (!JOB_ID.test(job!) || !LANE.test(lane!)) return 'malformed';
  return {
    ms,
    kind: PINNED_WHY.has(why!) ? (why as DevinRouteKind) : 'unrecognized',
    job: job!,
    why: why!,
    lane: lane!,
    body,
  };
}

interface Acc {
  jobs: Set<string>;
  days: Set<string>;
  rows: number;
  lanes: Map<string, number>;
  examples: string[];
  samples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

const newAcc = (): Acc => ({
  jobs: new Set(), days: new Set(), rows: 0, lanes: new Map(),
  examples: [], samples: [], firstMs: null, lastMs: null,
});

/** Record one row: bump tallies, keep bounded distinct samples/examples, track the UTC day and time bounds. */
const touch = (acc: Acc, ms: number, job: string | null, lane: string | null, body: string, unrecognized: boolean): void => {
  acc.rows += 1;
  acc.days.add(dayOfMs(ms));
  if (job !== null) acc.jobs.add(job);
  if (lane !== null) acc.lanes.set(lane, (acc.lanes.get(lane) ?? 0) + 1);
  if (unrecognized && acc.samples.length < MAX_CELL_SAMPLES && !acc.samples.includes(body)) {
    acc.samples.push(body === '' ? '(none)' : body.slice(0, MAX_SAMPLE_CHARS));
  }
  if (job !== null && SAFE_JOB_ID.test(job) && acc.examples.length < MAX_EXAMPLE_JOBS && !acc.examples.includes(job)) {
    acc.examples.push(job);
  }
  acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
  acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
};

function tallyOf(map: Map<string, number>): DevinRouteTally[] {
  return [...map.entries()]
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, MAX_PROMPT_TALLIES);
}

/**
 * Pure: fold one journal tail into per-reason devin-route cells plus
 * the drift bucket. Only DEVIN_ROUTE rows inside
 * [nowMs - windowHours, nowMs] count; other event kinds, out-of-window
 * rows and malformed bodies are skipped.
 */
export function foldDevinRouteEvents(text: string, nowMs: number, windowHours: number): DevinRouteFold {
  const since = nowMs - windowHours * 3_600_000;
  const until = nowMs;
  const fold: DevinRouteFold = { cells: [], malformedLines: 0 };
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
    if (ms < since || ms > until) continue;
    const parsed = parseRow(rest, ms);
    if (parsed === 'malformed') { fold.malformedLines += 1; continue; }
    if (parsed === null) continue;

    if (parsed.kind === 'unrecognized') {
      touch(drift, parsed.ms, parsed.job, parsed.lane, parsed.body, true);
      continue;
    }
    let acc = typed.get(parsed.kind);
    if (acc === undefined) {
      acc = newAcc();
      typed.set(parsed.kind, acc);
    }
    touch(acc, parsed.ms, parsed.job, parsed.lane, parsed.body, false);
  }

  const toCell = (cellKey: string, kind: DevinRouteKind, acc: Acc): DevinRouteCell => ({
    cellKey,
    kind,
    jobs: acc.jobs.size,
    days: acc.days.size,
    rows: acc.rows,
    lanes: tallyOf(acc.lanes),
    examples: acc.examples,
    samples: acc.samples,
    firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
    lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
  });

  fold.cells = [
    ...[...typed.entries()].map(([kind, acc]) => toCell(`why:${kind}`, kind as DevinRouteKind, acc)),
    ...(drift.rows > 0 ? [toCell('unrecognized', 'unrecognized', drift)] : []),
  ].sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: cells whose recorded refusal evidence reaches the recurring
 * bars — typed cells need enough distinct jobs across enough distinct
 * UTC days; the drift cell needs enough recorded rows across the same
 * day bar (a body outside the grammar has no reliable job position, so
 * rows are its recurrence measure). Sorted by row count descending —
 * the most persistent mismatches first — then day count, then cell
 * key.
 */
export function devinRouteCells(fold: DevinRouteFold): DevinRouteCell[] {
  return fold.cells
    .filter((cell) => cell.kind === 'unrecognized'
      ? cell.rows >= DEVIN_ROUTE_MIN_JOBS && cell.days >= DEVIN_ROUTE_MIN_DAYS
      : cell.jobs >= DEVIN_ROUTE_MIN_JOBS && cell.days >= DEVIN_ROUTE_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/dispatchd.py\'s ev() writes each tick (contrib/mac/restock.py shares the stream for its own verdicts), a different stream from queue/dispatch-events.log (planner events), from metrics/jobs.jsonl (the metric() receipts — the claim row\'s lane_override field covers market placement moves, not this scope verdict) and from metrics/work-market.jsonl (the market_metric route_decision rows unfedBacklogItems folds, which record only the lane-level devin_scope_unavailable reason code). In the claim loop, after work_market.choose picks a lane for a ready row whose task envelope spec carries preferred_lane="devin" and the choice is not devin, dispatchd recomputes batch_sessions.devin_route(repo, size, BS_CFG) — the batch-session Devin scope policy — and when it returns a refusal reason emits `DEVIN_ROUTE <job> <why> -> <lane>`: why is repo-not-eligible (the job\'s repo is outside devin.eligible_repos in the live batch-sessions.json — default ["phantom"]) or size-not-sm (the _size_hint envelope size<=N is absent — math.inf maps to None — or above devin.sm_max_lines — default 100), and lane is the lane the shared market actually claimed. The router, the size hint, the eligibility config and the ev() call are pinned, Security-reviewed ops machinery in contrib/mac that agents never edit live.';

const NO_CHANGE = 'If the window has rolled forward, the refusals traced to deliberate operator state (a devin seat parked or re-scoped on purpose, an eligible_repos change already landed in batch-sessions.json, producers already fixed to stop naming devin for ineligible work), this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: DevinRouteCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function examplesText(cell: DevinRouteCell): string {
  return cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.join(', ')}.`;
}

function lanesText(cell: DevinRouteCell): string {
  if (cell.lanes.length === 0) return '';
  const shown = cell.lanes.slice(0, MAX_PROMPT_TALLIES)
    .map((t) => `'${t.text}' (${t.count})`).join(', ');
  const more = cell.lanes.length > MAX_PROMPT_TALLIES ? ' (and more)' : '';
  return ` Landing lanes recorded: ${shown}${more}.`;
}

const KIND_TEXT: Record<Exclude<DevinRouteKind, 'unrecognized'>, { what: string; meaning: string; hunt: string }> = {
  'repo-not-eligible': {
    what: 'repo-not-eligible refusals',
    meaning: 'jobs whose envelope spec names preferred_lane="devin" keep being claimed onto other lanes because the job\'s repo is outside devin.eligible_repos — the producer hint names a seat the Devin scope policy refuses for that repository',
    hunt: 'which producers keep minting devin-preferring envelopes for repos outside the configured eligible set — the preferred_lane writers in this repository (queuegen, restock, router-queue sync and the work-market spec path) versus a deliberate eligible_repos widening that has not landed in contrib/mac/batch-sessions.json (ops config this repository only reads — report, never edit). Join metrics/jobs.jsonl claim rows by the example job ids for the refused jobs\' repo field: one repo recurring means a scoped producer bug, many repos means the hint vocabulary drifted',
  },
  'size-not-sm': {
    what: 'size-not-sm refusals',
    meaning: 'jobs whose envelope spec names preferred_lane="devin" keep being claimed onto other lanes because devin_route cannot prove them small — the _size_hint envelope size<=N is absent (math.inf maps to None) or above devin.sm_max_lines; note a missing size hint refuses exactly like an oversized one, so producers that stopped emitting size<=N silently lose the Devin seat',
    hunt: 'whether the refused jobs genuinely exceed devin.sm_max_lines — read the named jobs\' .line/.prompt envelopes under the runs queue dir for their size<=N hints against the configured cap — or carry no size hint at all, which is the same verdict by contract; then find which hint writers in this repository stopped emitting size<=N or started over-promising on devin-sized work. A mis-calibrated sm_max_lines in batch-sessions.json is ops config to report, never edit live',
  },
};

function refusalPrompt(cell: DevinRouteCell, lowerBound: boolean): string {
  const kind = KIND_TEXT[cell.kind as Exclude<DevinRouteKind, 'unrecognized'>];
  return [
    `Phantom's claim loop keeps recording DEVIN_ROUTE '${cell.kind}' refusals — ${cell.jobs} distinct job(s) across ${cell.rows} row(s) spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each 'DEVIN_ROUTE <job> ${cell.kind} -> <lane>' row is dispatchd's verdict that a ready row whose spec carried preferred_lane="devin" was claimed onto another lane AND the batch-session Devin scope policy independently refused the seat for ${kind.meaning}. The market's own accounting sees only the lane-level devin_scope_unavailable code — this line is the only record joining the hint, the refusal clause and the landing lane.${seenText(cell)}${lanesText(cell)}${examplesText(cell)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring refusals before changing anything: ${kind.hunt}. Fix what lives here — for example the preferred_lane or size<=N hint emission in this repository's queue producers, a reader that should surface devin scope refusals the way this backlog item does, or queue evidence that attributes the refused jobs' repos and sizes. If the pinned rule list is what drifted — contrib/mac/dispatchd.py, contrib/mac/batch_sessions.py and contrib/mac/batch-sessions.json are the reviewed sources and the live copies install only through the Security-reviewed path — name the drift; a scope check that fires on legitimate fleet operation is a finding with the offending envelopes attached, never a check to weaken, bypass or re-pin from a session.`,
    '',
    `If the window has rolled forward, the refusals traced to deliberate operator state or a since-landed config change, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function unrecognizedPrompt(cell: DevinRouteCell, lowerBound: boolean): string {
  const samplesText = cell.samples.length === 0 ? '' : ` Recorded body sample(s): ${cell.samples.map((s) => `'${s}'`).join(', ')}.`;
  return [
    `Phantom's claim loop keeps emitting DEVIN_ROUTE rows outside the writer's closed vocabulary — ${cell.rows} row(s) across ${cell.days} UTC day(s) inside the window${cell.jobs > 0 ? `, ${cell.jobs} distinct job id(s) parseable` : ''}.`,
    '',
    `Each row carries the verb but a body no fold recognizes. The pinned writer's line is '<job> <why> -> <lane>' with why inside {repo-not-eligible, size-not-sm} — devin_route's whole refusal vocabulary — so an unknown body means either contrib/mac/dispatchd.py or contrib/mac/batch_sessions.py drifted to a new refusal reason or emit shape, or the journal line is corruption — and whatever it means, it is routing evidence this repository cannot yet classify.${seenText(cell)}${lanesText(cell)}${examplesText(cell)}${samplesText}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the drift before changing anything: diff the live ~/.ashlr-runs/bin/dispatchd.py and batch_sessions.py against contrib/mac/ (the pinned files install only through the reviewed path — a live diff means the pin broke, a Security matter to report), and check whether the recorded bodies name a new devin_route refusal reason or emit shape this repository should fold — devin_route's return sites and the DEVIN_ROUTE call site are the only writers of this line. If the bodies are a deliberate ops-side change, the fold needs a reviewed update naming the new shape; if they are corruption or forgery, the journal's integrity is the finding.`,
    '',
    `If the window has rolled forward, the drift was a transient pinned-file state that has since re-converged, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const KIND_TITLE: Record<DevinRouteKind, string> = {
  'repo-not-eligible': 'Jobs preferring devin keep refused as repo-not-eligible',
  'size-not-sm': 'Jobs preferring devin keep refused as size-not-sm',
  'unrecognized': 'Devin-route rows outside the writer\'s vocabulary',
};

function devinRouteItem(cell: DevinRouteCell, repo: string, truncated: boolean): CloudBacklogItem {
  return {
    id: `fleet-devin-route-${sha(`devin-route:${cell.cellKey}`)}`,
    title: KIND_TITLE[cell.kind].slice(0, MAX_TITLE_CHARS),
    prompt: cell.kind === 'unrecognized' ? unrecognizedPrompt(cell, truncated) : refusalPrompt(cell, truncated),
    area: 'devin-route',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring devin-route
 * cells. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function devinRouteBacklogItems(opts: DevinRouteItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? DEVIN_ROUTE_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, DEVIN_ROUTE_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, DEVIN_ROUTE_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldDevinRouteEvents(tail.text, nowMs, windowHours);
    const cells = devinRouteCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? DEVIN_ROUTE_MAX_ITEMS, DEVIN_ROUTE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => devinRouteItem(cell, repo, tail.truncated));
  } catch {
    return [];
  }
}
