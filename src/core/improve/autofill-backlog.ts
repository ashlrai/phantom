/**
 * autofill-backlog.ts — fold the self-supply feeder's per-lane
 * AUTOFILL verdicts into the improvement backlog.
 *
 * Source: the planner journal `<runsDir>/queue/dispatch-events.log` —
 * the same file LEADER, AUTOFILL, SUPERSEDED, PLANNER_TICK and the
 * planner's own verdict rows share (a different stream from the
 * runs-ROOT dispatch-events.log, which is contrib/mac/dispatchd.py's
 * ev() journal). The AUTOFILL rows are written by
 * recordAutofillEvent in src/core/fleet/autofill-run.ts, invoked by
 * runAutofillTick inside `phm fleet self-tick`'s autofill stage: each
 * apply-mode pass judges which lanes are starved (fewer ready rows
 * than their slot target) and, for each starved lane, either fills it
 * from candidate bets or records why it could not. One row per
 * starved lane per pass:
 *
 *   <local 'YYYY-MM-DD HH:MM:SS'> AUTOFILL {"schema":"queue.autofill.event.v1","ts":"<ISO>","lane":"<lane>","drafted":<n>,"applied":<n>,"skipped":<n>,"reason":"<why>"} src=autofill
 *
 * applied counts the drafted bets actually written to the queue —
 * under the pinned writer applied is always 0 or drafted.length, so
 * applied>0 is a fed lane and applied===0 is a starved lane the pass
 * could not feed. Refusals repeat every tick; the writer records an
 * identical refusal (applied=0, drafted=0, same reason) at most once
 * per hour per lane, so the journal undercounts refusal ticks — the
 * prompts state that as a lower bound. Dry-run passes record nothing.
 *
 * Until now the family had no reader: planner-pass-backlog folds the
 * same journal's LEADER rows and explicitly defers AUTOFILL,
 * SUPERSEDED and PLANNER_TICK rows to "other feeds' contracts" — this
 * is the AUTOFILL contract. The supply-gap fold reads the
 * self-supply step's own gaps verdicts, generator-yield reads
 * generation.jsonl candidate-level rejects, and unfed-capacity
 * measures slot starvation in work-market.jsonl — none of them sees
 * the per-lane verdict the feeder itself recorded: which starved
 * lanes it refused to feed, for which bounded reason, tick after
 * tick. A lane stuck on 'hourly cap', 'autofill off', 'autofill state
 * unknown', 'The lane has no slot target.', 'autofill failed: …' or a
 * fill summary that applied nothing never became work and never
 * became a backlog item.
 *
 * Honesty rules this feed keeps:
 *  - Read-only, bounded: the journal is read through readLedgerTail
 *    at AUTOFILL_TAIL_BYTES (the same 8 MiB the sibling fleet folds
 *    read journals at); a truncated tail is stated in every prompt as
 *    a lower bound, never hidden.
 *  - Recurring evidence only: a cell emits at AUTOFILL_MIN_ROWS
 *    recorded events across AUTOFILL_MIN_DAYS distinct UTC days
 *    inside the AUTOFILL_WINDOW_HOURS window — the same bars the
 *    sibling per-tick folds apply. The writer's hourly refusal dedup
 *    means a persistent condition still lands ~24 rows/day, so the
 *    day bar separates a sustained pattern from one bad patch.
 *  - Window and day buckets come from the event's own ISO ts field —
 *    the producer's recorded instant with an explicit zone — never
 *    the journal's zoneless local stamp; the stamp still has to pass
 *    the calendar check for the row to count at all.
 *  - applied===0 is the verdict of interest; applied>0 rows are the
 *    lane's own recovery evidence — counted per lane inside the
 *    window and quoted in prompts (flapping reads differently from a
 *    solid refusal), never folded into cells.
 *  - Prefix-scoped evidence: only rows whose post-timestamp remainder
 *    opens 'AUTOFILL {' are this feed's. Every other planner row —
 *    LEADER, SUPERSEDED, PLANNER_TICK, GUARDIAN and friends — is
 *    another feed's evidence and is skipped, never counted malformed.
 *    AUTOFILL rows whose JSON or fields fail the producer contract
 *    (schema, parseable ts, LANE_NAME lane, safe non-negative
 *    drafted/applied/skipped, string reason, the writer's
 *    applied∈{0,drafted} invariant) land in the single
 *    'fleet:unrecognized' drift cell with bounded scrubbed samples —
 *    pinned-contract drift stays visible, never silently classified.
 *    A bare 'AUTOFILL' token or whitespace-only tail counts malformed,
 *    the same empty-body accounting the sibling folds apply.
 *  - The reason field is bounded evidence, not a free string: the
 *    writer emits six literal reasons plus planAutofill's summary
 *    template and 'autofill failed: <err≤120ch>'; cells keep a
 *    top-N reason tally so recurring variants stay visible without
 *    unbounded samples.
 *  - Unlike the contrib/mac folds, this evidence is this
 *    repository's own machinery: autofill-run.ts lives in src/, so
 *    the caps (AUTOFILL_LANE_CAP=4, AUTOFILL_TOTAL_CAP=12) and the
 *    off-flag read are ordinary code a fix can change here — the
 *    prompt says so instead of deferring everything to pinned ops.
 *  - Fleet machinery only: the journal describes this install's
 *    feeder and carries no repo column, so items emit only when the
 *    backlog target's repository name is 'phantom' — the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *    Dedup is downstream: the item id hashes the cell kind and lane
 *    only (never counts, reasons or timestamps), so a refresh
 *    re-derives the same id while the pattern persists and a quiet
 *    window simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by lane × kind diversity. */
export const AUTOFILL_MAX_ITEMS = 10;
const AUTOFILL_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const AUTOFILL_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds read journals at. At the observed self-tick cadence that
 * covers several days; prompts state any truncation as a lower bound.
 */
export const AUTOFILL_TAIL_BYTES = 8 * 1024 * 1024;
/** Recorded events a cell needs inside the window… */
export const AUTOFILL_MIN_ROWS = 3;
/** …all inside this many distinct UTC days. */
export const AUTOFILL_MIN_DAYS = 2;
/** Journal path under the runs dir: queue/dispatch-events.log — the planner journal the AUTOFILL writer appends to (never the runs-ROOT file, a different stream). */
export const AUTOFILL_EVENTS_RELATIVE = 'queue/dispatch-events.log';
/** The event schema the producer pins (src/core/fleet/autofill-run.ts AUTOFILL_EVENT_SCHEMA). */
const AUTOFILL_EVENT_SCHEMA = 'queue.autofill.event.v1';
/** The producer's lane-name contract (autofill-run.ts LANE_NAME). */
const LANE_NAME = /^[a-z][a-z0-9-]{0,30}$/;
/** The fleet's own repository label: feeder evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct reason samples quoted on a cell before the remainder is summarized. */
const MAX_CELL_REASONS = 3;
/** Per-reason character cap inside a prompt. */
const MAX_REASON_CHARS = 160;
/** Distinct drift bodies quoted on the unrecognized cell before the remainder is summarized. */
const MAX_CELL_SAMPLES = 3;
/** Per-sample character cap inside a prompt. */
const MAX_SAMPLE_CHARS = 160;

const fieldText = (value: string, max: number): string =>
  scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

export interface AutofillItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default AUTOFILL_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/queue/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default AUTOFILL_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The cell-forming verdict kinds for starved lanes the pass could not feed; 'unrecognized' is the drift bucket. */
export type AutofillKind = 'cap' | 'off' | 'state-unknown' | 'no-target' | 'failed' | 'unfed';
export type AutofillDetail = AutofillKind | 'unrecognized';

export interface AutofillReasonTally {
  /** The recorded reason, scrubbed and capped. */
  reason: string;
  /** Rows carrying this reason inside the cell. */
  rows: number;
}

export interface AutofillCell {
  /** '<lane>:<kind>' for typed cells — 'fleet:unrecognized' for rows outside the producer contract. */
  cellKey: string;
  kind: AutofillDetail;
  /** The starved lane on typed cells; null on the drift cell. */
  lane: string | null;
  /** Total recorded rows folded into the cell. */
  rows: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** Drafted and applied totals across the cell's rows — the feeder's own throughput evidence. */
  drafted: number;
  applied: number;
  skipped: number;
  /** Top reasons with row counts on typed cells, most frequent first; empty on drift. */
  reasons: AutofillReasonTally[];
  /** Distinct reasons seen on the cell — exceeds reasons.length when the tally was capped. */
  reasonDistinct: number;
  /** Up to MAX_CELL_SAMPLES recorded bodies on the unrecognized cell, scrubbed and capped; empty on typed cells. */
  samples: string[];
}

export interface AutofillFedLane {
  /** Fed rows (applied>0) recorded for this lane inside the window. */
  rows: number;
  /** ISO bounds of those rows; null fields when none. */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface AutofillFold {
  cells: AutofillCell[];
  /**
   * Structurally broken timestamped rows, AUTOFILL rows with an
   * empty body, and rows whose stamp fails the calendar check.
   * Timestamped rows outside the 'AUTOFILL {' prefix are other
   * feeds' planner evidence and are never counted here.
   */
  malformedLines: number;
  /** Fed rows (applied>0) inside the window, per lane — the lanes' own recovery evidence. */
  fed: Map<string, AutofillFedLane>;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The journal's local wall-time stamps carry no zone; reading them as
 * UTC keeps every row on one clock — the same convention the sibling
 * dispatch-events.log folds apply to this journal family. The stamp
 * is envelope only: the event's own ISO ts field is what windows and
 * day-buckets a row.
 */
function stampMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

const LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (.*)$/;
/** This feed's row prefix: the writer emits 'AUTOFILL <compact JSON> src=autofill' after the stamp. */
const AUTOFILL_HEAD = 'AUTOFILL {';
const AUTOFILL_BARE = 'AUTOFILL';
const SRC_SUFFIX = ' src=autofill';
const REASON_FAILED_PREFIX = 'autofill failed:';

interface ParsedEvent {
  /** The event's own ISO ts, epoch ms — the window and day clock. */
  ms: number;
  lane: string;
  drafted: number;
  applied: number;
  skipped: number;
  reason: string;
}

/**
 * Parse one AUTOFILL row's JSON payload under the producer contract
 * mirrored from readAutofillEvents plus the writer's applied∈{0,drafted}
 * invariant. Returns null when the payload is not a contract event —
 * the caller routes those to the drift cell, never to a typed cell.
 */
function parseEvent(json: string): ParsedEvent | null {
  let e: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    e = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (e['schema'] !== AUTOFILL_EVENT_SCHEMA) return null;
  if (typeof e['ts'] !== 'string') return null;
  const ms = Date.parse(e['ts']);
  if (!Number.isFinite(ms)) return null;
  if (typeof e['lane'] !== 'string' || !LANE_NAME.test(e['lane'])) return null;
  const counts = [e['drafted'], e['applied'], e['skipped']];
  if (!counts.every((n) => Number.isSafeInteger(n) && (n as number) >= 0)) return null;
  const drafted = e['drafted'] as number;
  const applied = e['applied'] as number;
  const skipped = e['skipped'] as number;
  // The writer's own invariant: applied is 0 or the full drafted count —
  // a partial application is a contract the journal has never emitted.
  if (applied !== 0 && applied !== drafted) return null;
  if (typeof e['reason'] !== 'string' || e['reason'].trim() === '') return null;
  return { ms, lane: e['lane'], drafted, applied, skipped, reason: e['reason'] };
}

/** The bounded kind a starved-lane refusal lands in; fed rows never reach here. */
function kindOf(reason: string): AutofillKind {
  if (reason === 'hourly cap') return 'cap';
  if (reason === 'autofill off') return 'off';
  if (reason === 'autofill state unknown') return 'state-unknown';
  if (reason === 'The lane has no slot target.') return 'no-target';
  if (reason.startsWith(REASON_FAILED_PREFIX)) return 'failed';
  return 'unfed';
}

interface Acc {
  rows: number;
  days: Set<string>;
  drafted: number;
  applied: number;
  skipped: number;
  /** Reason → row count on the cell. */
  reasons: Map<string, number>;
  /** Distinct reasons seen — tracks before the display cap applies. */
  reasonDistinct: number;
  samples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

const newAcc = (): Acc => ({
  rows: 0, days: new Set(), drafted: 0, applied: 0, skipped: 0,
  reasons: new Map(), reasonDistinct: 0, samples: [], firstMs: null, lastMs: null,
});

/** Record one row: bump tallies, keep the reason tally on typed rows and bounded distinct bodies on drift, track the UTC day and time bounds. */
const touch = (acc: Acc, ms: number, row: { drafted: number; applied: number; skipped: number; reason: string | null; body: string | null }): void => {
  acc.rows += 1;
  acc.days.add(dayOfMs(ms));
  acc.drafted += row.drafted;
  acc.applied += row.applied;
  acc.skipped += row.skipped;
  if (row.reason !== null) {
    if (!acc.reasons.has(row.reason)) acc.reasonDistinct += 1;
    acc.reasons.set(row.reason, (acc.reasons.get(row.reason) ?? 0) + 1);
  }
  if (row.body !== null && acc.samples.length < MAX_CELL_SAMPLES && !acc.samples.includes(row.body)) {
    acc.samples.push(row.body === '' ? '(none)' : fieldText(row.body, MAX_SAMPLE_CHARS));
  }
  acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
  acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
};

function cellOf(key: string, kind: AutofillDetail, lane: string | null, acc: Acc): AutofillCell {
  const reasons = [...acc.reasons.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_CELL_REASONS)
    .map(([reason, rows]) => ({ reason: fieldText(reason, MAX_REASON_CHARS), rows }));
  return {
    cellKey: key,
    kind,
    lane,
    rows: acc.rows,
    days: acc.days.size,
    firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
    lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
    drafted: acc.drafted,
    applied: acc.applied,
    skipped: acc.skipped,
    reasons,
    reasonDistinct: acc.reasonDistinct,
    samples: acc.samples,
  };
}

/**
 * Pure: fold one journal tail into per-lane-per-kind refusal cells
 * plus the in-window fed-lane context. Only AUTOFILL rows inside
 * [nowMs - windowHours, nowMs] — windowed on the event's own ISO ts —
 * count; other planner rows, out-of-window rows and malformed bodies
 * are skipped or counted malformed per the header's rules.
 */
export function foldAutofillEvents(
  text: string,
  nowMs: number,
  windowHours: number,
): AutofillFold {
  const since = nowMs - windowHours * 3_600_000;
  const fold: AutofillFold = { cells: [], malformedLines: 0, fed: new Map() };
  const typed = new Map<string, { lane: string; kind: AutofillKind; acc: Acc }>();
  const drift = newAcc();

  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m === null) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    if (!Number.isFinite(stampMs(m[1]!, m[2]!))) { fold.malformedLines += 1; continue; }
    const rest = m[3]!;

    // Prefix scope first: only 'AUTOFILL {' rows are this feed's — every
    // other planner row (LEADER, SUPERSEDED, PLANNER_TICK, …) belongs to
    // another feed and is skipped without comment. A bare 'AUTOFILL'
    // token or a whitespace-only tail is the empty-body corrupt case.
    if (rest === AUTOFILL_BARE || /^AUTOFILL\s*$/.test(rest)) { fold.malformedLines += 1; continue; }
    if (!rest.startsWith(AUTOFILL_HEAD)) continue;
    let json = rest.slice('AUTOFILL '.length);
    if (json.endsWith(SRC_SUFFIX)) json = json.slice(0, -SRC_SUFFIX.length);
    // The stamp is envelope only — but for rows whose JSON never parses
    // it is the only clock, so it windows drift the same way siblings
    // window their journal rows.
    const stamp = stampMs(m[1]!, m[2]!);
    const event = parseEvent(json);
    if (event === null) {
      // Contract drift: an AUTOFILL-prefixed row that fails the producer
      // contract lands in the drift cell verbatim (bounded), never typed.
      if (stamp >= since && stamp <= nowMs) {
        touch(drift, stamp, {
          drafted: 0, applied: 0, skipped: 0, reason: null, body: rest,
        });
      }
      continue;
    }
    if (event.ms < since || event.ms > nowMs) continue;

    if (event.applied > 0) {
      // Fed evidence: the lane's own recovery signal — counted per lane,
      // quoted in prompts, never a cell.
      let fed = fold.fed.get(event.lane);
      if (fed === undefined) {
        fed = { rows: 0, firstSeen: null, lastSeen: null };
        fold.fed.set(event.lane, fed);
      }
      fed.rows += 1;
      fed.firstSeen = fed.firstSeen === null || event.ms < Date.parse(fed.firstSeen) ? new Date(event.ms).toISOString() : fed.firstSeen;
      fed.lastSeen = fed.lastSeen === null || event.ms > Date.parse(fed.lastSeen) ? new Date(event.ms).toISOString() : fed.lastSeen;
      continue;
    }

    const kind = kindOf(event.reason);
    const key = `${event.lane}:${kind}`;
    let entry = typed.get(key);
    if (entry === undefined) {
      entry = { lane: event.lane, kind, acc: newAcc() };
      typed.set(key, entry);
    }
    touch(entry.acc, event.ms, {
      drafted: event.drafted, applied: event.applied, skipped: event.skipped,
      reason: event.reason, body: null,
    });
  }

  const cells: AutofillCell[] = [];
  for (const [key, entry] of typed.entries()) {
    cells.push(cellOf(key, entry.kind, entry.lane, entry.acc));
  }
  if (drift.rows > 0) {
    cells.push(cellOf('fleet:unrecognized', 'unrecognized', null, drift));
  }

  fold.cells = cells.sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: cells whose recorded refusal evidence reaches the recurring
 * bars — every kind needs enough recorded events across enough
 * distinct UTC days (the same row/day bars the sibling per-tick folds
 * apply; the writer's hourly dedup still lands ~24 rows/day on a
 * persistent refusal, so the day bar is what separates a sustained
 * pattern from one bad patch). Sorted by row count descending — the
 * most persistent patterns first — then day count, then cell key.
 */
export function autofillCells(fold: AutofillFold): AutofillCell[] {
  return fold.cells
    .filter((cell) => cell.rows >= AUTOFILL_MIN_ROWS && cell.days >= AUTOFILL_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is queue/dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the planner journal shared by LEADER, AUTOFILL, SUPERSEDED, PLANNER_TICK and the planner\'s own verdict rows (the runs-ROOT dispatch-events.log is a different stream: contrib/mac/dispatchd.py\'s ev() journal). The AUTOFILL rows are written by recordAutofillEvent in src/core/fleet/autofill-run.ts from runAutofillTick, which `phm fleet self-tick` runs each tick: judgeLanes marks lanes starved (fewer ready rows than their slot target), the hourly budget is AUTOFILL_LANE_CAP=4 applied bets per lane and AUTOFILL_TOTAL_CAP=12 per hour counted from prior applied events, and each starved lane either fills from candidate bets or records one bounded reason — \'hourly cap\', \'autofill off\' or \'autofill state unknown\' (the autofill.off live-config read), \'The lane has no slot target.\', \'autofill failed: <err>\', or the fill\'s own summary. Refusals repeat every tick but the writer records an identical refusal at most once per hour per lane, and dry-run passes record nothing, so the journal is a lower bound on refusal ticks.';

const NO_CHANGE = 'If the window has rolled forward, the pattern traced to deliberate operator state (autofill.off set on purpose, a since-restored slot target, a since-landed supply repair), this checkout is not the fleet repository the journal describes, or the cause lives in live fleet config the checkout cannot see — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: AutofillCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function countsText(cell: AutofillCell): string {
  return ` The cell records ${cell.drafted} drafted and ${cell.applied} applied bet(s) plus ${cell.skipped} skipped candidate(s) across its rows.`;
}

function reasonsText(cell: AutofillCell): string {
  if (cell.reasons.length === 0) return '';
  const tally = cell.reasons.map((r) => `'${r.reason}' (${r.rows} row(s))`).join(', ');
  const more = cell.reasonDistinct > cell.reasons.length
    ? ` — ${cell.reasonDistinct} distinct reasons recorded, top ${cell.reasons.length} shown`
    : '';
  return ` Reason(s): ${tally}${more}.`;
}

function fedText(fold: AutofillFold, lane: string | null): string {
  if (lane === null) return '';
  const fed = fold.fed.get(lane);
  if (fed === undefined || fed.rows === 0) {
    return ` No fed AUTOFILL row (applied>0) for ${lane} is recorded inside the same retained window — inside these verdicts the feeder never landed a bet for this lane here.`;
  }
  const span = fed.firstSeen !== null && fed.lastSeen !== null && fed.firstSeen !== fed.lastSeen
    ? ` (${fed.firstSeen} through ${fed.lastSeen})`
    : '';
  return ` ${fed.rows} fed AUTOFILL row(s) for ${lane} (applied>0) are recorded inside the same retained window${span} — the feeder did land bets for this lane at those ticks, so the refusals read as intermittent or clustered rather than one solid stall.`;
}

function samplesText(cell: AutofillCell): string {
  return cell.samples.length === 0 ? '' : ` Recorded body sample(s): ${cell.samples.map((s) => `'${s}'`).join(', ')}.`;
}

/** What each kind means and where to hunt — keyed by kind. */
const KIND_TEXT: Record<AutofillDetail, { what: string; meaning: string; hunt: string }> = {
  cap: {
    what: 'starved lanes left unfed by the hourly intake cap',
    meaning: 'the self-supply feeder kept refusing to feed a starved lane because the hourly applied-bet budget was already spent — AUTOFILL_LANE_CAP=4 per lane and AUTOFILL_TOTAL_CAP=12 across lanes, counted from prior applied events in this same journal',
    hunt: 'decide whether the cap is the real constraint or a symptom: if demand genuinely exceeds 12 applied bets/hour fleet-wide, the cap constants in src/core/fleet/autofill-run.ts are this repository\'s own code — a reviewed change there is ordinary work, but weigh it against what the cap protects (candidate supply quality, queue noise); if the cap is fine, the binding constraint is upstream — candidate yield in metrics/generation.jsonl (the generator-yield feed\'s cells), duplicate or stopped-family refusals, or lanes soaking the shared budget while others starve. Check queue/autofill.status or `phm fleet self-tick` status output for the live used/remaining numbers before proposing a number',
  },
  off: {
    what: 'starved lanes unfed while autofill is switched off',
    meaning: 'the autofill.off live-config key read true, so every starved lane was refused with \'autofill off\' — the kill switch is deliberate machinery, but a lane starving for days under it is either intended conservation or a flag that drifted on and stayed',
    hunt: 'first establish intent: readAutofillOff resolves the live config layer (src/core/fleet/autofill-run.ts) — check whether the off state is a deliberate operator choice (a conservation window, a supply pause) by looking for the config write that set autofill.off and any comms/docs noting it; an unexplained off flag on a starving fleet is the finding. If deliberate, report no-change; if the flag drifted on, the fix is live config, not this repository',
  },
  'state-unknown': {
    what: 'starved lanes unfed because the off-flag read failed',
    meaning: 'readAutofillOff returned neither true nor false — the live config layer resolved degraded or threw, so the tick treated the state as unknown and refused every starved lane rather than guess',
    hunt: 'this is a config-custody anomaly, not a supply verdict: the live config reader (createConfigReader in autofill-run.ts) could not resolve — degraded layer, unreadable store, or a resolution error. Find why the config read is failing (the same degraded signal may appear in other fleet status surfaces), and check whether the refusal is fail-closed by design — it is, and the journal proves it kept happening across days',
  },
  'no-target': {
    what: 'starved lanes the feeder cannot size because they have no slot target',
    meaning: 'runQueueAutofill returned {error:\'no-target\'} — the lane\'s slot target read null, so the pass recorded \'The lane has no slot target.\' for a lane judgeLanes had just called starved',
    hunt: 'the gap is in live fleet config, not candidate supply: judgeLanes starved the lane on one target reading while runQueueAutofill saw counts.target null — check queue/slots.json (or whichever live layer carries lane targets) for the lane\'s entry, and the fleet-profile/slot-target producers that write it; a lane alternating between starved-with-target and no-target is a config consistency bug worth its own fix',
  },
  failed: {
    what: 'starved lanes the feeder\'s fill kept throwing on',
    meaning: 'the fill call itself threw — runQueueAutofill failed on a real read or write (queue store, candidate gather, proposeBets, apply write) and the tick recorded \'autofill failed: <err>\' with the error text bounded to 120 chars',
    hunt: 'read the recorded reason samples — they carry the bounded error text — and reproduce the failing read or write: the queue store under <runsDir>/queue, the bets-propose candidate gather over this checkout, or the apply path\'s store.add writes. A recurring identical error across days is a real defect in this repository\'s feeder path; correlate with metrics/generation.jsonl for whether the propose side was even reached',
  },
  unfed: {
    what: 'starved lanes the fill ran for but applied nothing',
    meaning: 'the fill executed and returned a summary — not one of the bounded refusal literals — yet applied stayed 0: the lane stayed starved with no bets queued (candidate supply exhausted, every candidate refused as duplicate/already-shipped/stopped-family/missing-capability, or the drafted set never applied)',
    hunt: 'this is the supply-side verdict: join metrics/generation.jsonl for the candidate-level reject reasons the generator-yield feed already folds (stopped families, yield below 25%, missing capability), the queue store for what the lane already holds, and the bets-propose/bets-check pipeline for whether new bets are being minted at all. Distinguish "no more new bets found" (supply dry) from "bets exist but all refused" (filter too strict or lane capability mismatch) before changing anything',
  },
  unrecognized: {
    what: 'AUTOFILL journal rows outside the producer contract',
    meaning: 'AUTOFILL-prefixed rows keep landing that fail the queue.autofill.event.v1 contract — bad JSON, a drifted schema, an off-contract lane or count shape, a partial-application invariant violation, or journal corruption the fold refuses to classify',
    hunt: 'read the recorded body samples and diff them against src/core/fleet/autofill-run.ts\'s recordAutofillEvent/runAutofillTick emit shape and readAutofillEvents\' validation — a new legitimate emit shape means the pinned contract in this feed (and readAutofillEvents itself) needs the new shape added deliberately, never guessed; corruption means the journal writer itself is suspect',
  },
};

function autofillPrompt(cell: AutofillCell, fold: AutofillFold, lowerBound: boolean): string {
  const text = KIND_TEXT[cell.kind];
  const recurring = `${cell.rows} recorded event(s)`;
  const laneText = cell.lane === null ? '' : ` for lane '${cell.lane}'`;
  const drift = cell.kind === 'unrecognized'
    ? ' The recorded bodies sit outside the producer\'s pinned contract — writer drift or journal corruption, never silently classified.'
    : '';
  const lowerBoundNote = cell.kind === 'unrecognized'
    ? ''
    : ' The writer records an identical refusal at most once per hour per lane and dry-run passes record nothing, so these rows are a lower bound on refusal ticks.';
  return [
    `Phantom's self-supply feeder keeps recording AUTOFILL '${cell.kind}' verdicts${laneText} — ${recurring} spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each row is the feeder's own per-pass record of a starved lane it could not feed: ${text.meaning}.${drift}${lowerBoundNote}${seenText(cell)}${countsText(cell)}${reasonsText(cell)}${samplesText(cell)}${fedText(fold, cell.lane)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring ${text.what} before changing anything: ${text.hunt}. Unlike the contrib/mac dispatcher folds, this machinery lives in this repository's src/ — autofill-run.ts, queue-autofill.ts, autofill-sources.ts and the self-tick stage that calls them are ordinary code here; live fleet config (autofill.off, slot targets, the queue store under the runs dir) is evidence to read, not code to edit.`,
    '',
    `If the window has rolled forward, the pattern traced to deliberate operator state, this checkout is not the fleet repository the journal describes, or the cause lives in live fleet config the checkout cannot see — ${NO_CHANGE}`,
  ].join('\n');
}

const KIND_TITLE: Record<AutofillDetail, string> = {
  cap: 'The autofill hourly cap keeps leaving lanes starved and unfed',
  off: 'Lanes keep starving while the autofill kill switch is on',
  'state-unknown': 'The autofill off-flag read keeps failing and starving lanes',
  'no-target': 'Starved lanes have no slot target for the feeder to size',
  failed: 'The autofill fill keeps throwing on starved lanes',
  unfed: 'The autofill fill runs but applies nothing to starved lanes',
  unrecognized: 'AUTOFILL rows keep landing outside the producer contract',
};

function autofillItem(cell: AutofillCell, fold: AutofillFold, repo: string, truncated: boolean): CloudBacklogItem {
  const lanePart = cell.lane === null ? '' : ` ${cell.lane}`;
  return {
    id: `fleet-autofill-${sha(`autofill:${cell.cellKey}`)}`,
    title: `${KIND_TITLE[cell.kind]}${lanePart}`.slice(0, MAX_TITLE_CHARS),
    prompt: autofillPrompt(cell, fold, truncated),
    area: 'autofill',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the planner journal's recurring AUTOFILL cells.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function autofillBacklogItems(opts: AutofillItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? AUTOFILL_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, AUTOFILL_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, AUTOFILL_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldAutofillEvents(tail.text, nowMs, windowHours);
    const cells = autofillCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? AUTOFILL_MAX_ITEMS, AUTOFILL_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => autofillItem(cell, fold, repo, tail.truncated));
  } catch {
    return [];
  }
}
