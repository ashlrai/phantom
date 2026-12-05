/**
 * Work-market route_decision ranking-input journal → self-improvement
 * backlog items.
 *
 * Every ready-row evaluation dispatchd's claim loop runs ends in one
 * work-market.v1 `route_decision` row appended to
 * <runsDir>/metrics/work-market.jsonl (contrib/mac/work_market.py
 * choose(), written through dispatchd's market_metric). Each row's
 * `ranking_inputs` records the market's per-lane view at that instant —
 * running, target, quota, empty_rate, yield_rate, cost_class, latency_s,
 * latency_source, posture, spend_down, fit — the exact inputs
 * lane_view() computed and choose()'s eligible-lane sort consumed. The
 * journal is append-only with no rotation, so readers take a bounded
 * tail.
 *
 * Until now the only reader of ranking_inputs was readRouteView
 * (src/core/queue/route-explain.ts)'s newest-row lookup behind `phm
 * route explain` — a point-in-time report someone had to run. The
 * sibling folds cover the journal's other channels: unfedBacklogItems
 * folds unfed_capacity rows and the per-job rejection reason codes,
 * marketPostureBacklogItems folds the posture events' reason
 * vocabulary, and the router outcome/weight folds join chosen_lane,
 * override and work_class. What nothing folded is the market's own
 * recorded ranking-sort evidence trending over time: the three
 * sort-key inputs that are quality signals rather than eligibility
 * rejects (eligibility codes — quota_exhausted, cost_class_unknown,
 * saturated, held — already reach unfedBacklogItems' reject cells).
 * A lane whose recorded yield_rate keeps sitting below the market's
 * own neutral default, whose empty_rate keeps reading at the fleet's
 * low-yield bar, or whose latency_s keeps measuring far above the
 * fleet median is a lane the market systematically ranks down — and
 * that condition never became work.
 *
 * marketRankingBacklogItems carries the same journal into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling fleet-evidence
 * sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail (the same 32 MiB bound the unfed and
 *    posture feeds use); nothing is written and no network is
 *    touched. A missing or unreadable file yields no items.
 *  - Rows count only under the writer's contract: schema
 *    'work-market.v1', event 'route_decision', a finite non-negative
 *    epoch-seconds ts inside the window plus the sibling folds'
 *    five-minute future skew, and a ranking_inputs record. Rows the
 *    writer emits without ranking_inputs (the invalid_requirements
 *    verdict) are producer-valid non-evidence — skipped, never
 *    counted invalid. Lane entries that fail shape are skipped
 *    entry-by-entry — never guessed, never partially trusted.
 *  - One instant per tick. market_metric stamps every row of a tick
 *    with the same NOW, and lane_view() runs once per tick, so rows
 *    sharing a ts are the same market snapshot re-recorded per
 *    evaluated job. The fold collapses them to one instant per
 *    (ts, lane): a field's adverse verdict requires every distinct
 *    value observed at that instant to be adverse, so a lane whose
 *    readings disagree inside one tick reads unknown, never adverse.
 *  - Recurring means recorded across days AND typical, not a blip:
 *    a (lane, kind) cell emits only when its adverse instants reach
 *    RANKING_MIN_INSTANTS across RANKING_MIN_DAYS distinct UTC days
 *    and make up at least RANKING_MIN_SHARE of the lane's known
 *    samples for that field inside the window — the posture feed's
 *    per-tick convention tightened by a share bar, because a field
 *    sampled thousands of times must not emit on a handful of dips.
 *  - Fleet machinery only: the journal carries no per-tick repository
 *    dimension — the market view describes this install's lanes — so
 *    items emit only when the backlog target's repository name is
 *    'phantom', the same last-segment rule the sibling fleet-evidence
 *    sources apply.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Dedup is downstream: item ids hash the cell identity — never
 *    the counts or timestamps — so a refresh re-derives the same ids
 *    and appendUserBacklogItems adds only what is new; a lane whose
 *    ranking inputs recover simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { VERDICT_LOW_EMPTY_RATE } from '../fleet/lane-yield-verdict.js';
import { readLedgerTail, ROUTER_MARKET_LEDGER_RELATIVE } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; per-(lane, kind) cells stay well under this on a real fleet. */
export const MARKET_RANKING_MAX_ITEMS = 10;
const MARKET_RANKING_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention, in hours like the unfed and posture feeds on the same journal. */
export const MARKET_RANKING_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 32 MiB bound the
 * unfed and posture feeds read (route_decision rows dominate the
 * file). Prompts state any truncation as a lower bound.
 */
export const MARKET_RANKING_TAIL_BYTES = 32 * 1024 * 1024;
/** Future-skew allowance on row timestamps, the sibling folds' convention. */
const MARKET_RANKING_FUTURE_SKEW_SECONDS = 300;
/**
 * Adverse decision instants a (lane, kind) cell needs before it
 * counts as recurring — the posture feed's per-tick convention. One
 * market snapshot per tick means six instants is a burst across one
 * busy stretch, not a pattern; the day and share bars below carry the
 * recurrence weight.
 */
export const RANKING_MIN_INSTANTS = 6;
/** Distinct UTC days the adverse evidence must span — recurring means recorded across days. */
export const RANKING_MIN_DAYS = 2;
/**
 * The adverse share of the lane's known samples a cell needs before it
 * emits. The market samples every lane on every evaluated job, so a
 * field recorded thousands of times must show the adverse reading as
 * the lane's typical state — half or more — not a handful of dips.
 */
export const RANKING_MIN_SHARE = 0.5;
/**
 * yield_rate adverse bar: the market's own missing-data neutral. The
 * writer's eligible-lane sort ranks on `-(yield_rate or 0.5)` — a lane
 * with no recorded yield sorts exactly as a 0.5 lane would, so a
 * recorded yield below 0.5 is strictly worse than unmeasured.
 */
export const RANKING_YIELD_NEUTRAL = 0.5;
/**
 * latency_s adverse bars: the lane's recorded latency must reach both
 * LATENCY_FLOOR_SECONDS absolutely and LATENCY_FLEET_MULTIPLE times the
 * cross-lane median latency measured at the same instant — relative
 * evidence that one lane runs far slower than the fleet it shares the
 * ranking with, with an absolute floor so a uniformly fast fleet never
 * flags a merely-average lane.
 */
export const RANKING_LATENCY_FLOOR_SECONDS = 600;
export const RANKING_LATENCY_FLEET_MULTIPLE = 2;
/** The fleet's own repository label: market evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Lane identifiers the producer writes (dispatchd lane names) — the unfed feed's pattern. */
const LANE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded strings are unbounded text; flatten, scrub and cap before use. */
const MAX_NAME_CHARS = 60;
/** Distinct UTC days quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_DAYS = 4;

export interface MarketRankingItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/work-market.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default MARKET_RANKING_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/metrics/work-market.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default MARKET_RANKING_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Ledger-recorded names are regex-bounded already; scrub and cap defensively before display. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const dayOf = (tsSeconds: number): string => new Date(tsSeconds * 1000).toISOString().slice(0, 10);

/** The writer's bounded field shapes: rates are 0..1 fractions, latency a non-negative seconds figure. */
const rateValue = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
const latencyValue = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail, collapsed to one instant per (ts, lane)
// ---------------------------------------------------------------------------

/**
 * One market snapshot instant for one lane: every route_decision row a
 * tick emitted carries the same lane_view() output, so the fold keeps
 * the distinct values each tracked field showed across that instant's
 * rows. A singleton set is the ordinary case; a larger set means the
 * tick disagreed with itself and the instant reads unknown for that
 * field rather than adverse.
 */
interface LaneInstant {
  ts: number;
  lane: string;
  day: string;
  yields: Set<number>;
  empties: Set<number>;
  latencies: Set<number>;
}

export interface RankingFold {
  /** Valid in-window route_decision rows carrying a ranking_inputs record. */
  records: number;
  /** Retained-tail lines that failed JSON parse or the producer contract. */
  invalidRows: number;
  /** Collapsed (ts, lane) market snapshot instants inside the window. */
  instants: Map<string, LaneInstant>;
}

const instantKey = (ts: number, lane: string): string => `${ts}|${lane}`;

/**
 * Pure: fold one journal tail into per-(ts, lane) ranking-input
 * instants. Rows outside the window, malformed JSON, wrong
 * schema/event and non-finite timestamps are skipped; ranking_inputs
 * entries that fail shape contribute nothing. The writer's own
 * nulls stay absent — an unmeasured field is never evidence.
 */
export function foldRankingJournal(text: string, nowMs: number, windowHours: number): RankingFold {
  const fold: RankingFold = { records: 0, invalidRows: 0, instants: new Map() };
  const since = nowMs / 1000 - windowHours * 3600;
  const until = nowMs / 1000 + MARKET_RANKING_FUTURE_SKEW_SECONDS;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    // Cheap prefilter: route_decision rows are the dominant event and
    // the pinned writer emits compact JSON, so '"event":"route_decision"'
    // is verbatim.
    if (!trimmed.includes('"event":"route_decision"')) continue;
    let row: unknown;
    try { row = JSON.parse(trimmed); } catch { fold.invalidRows += 1; continue; }
    if (!isRecord(row) || row['schema'] !== 'work-market.v1' || row['event'] !== 'route_decision') {
      fold.invalidRows += 1;
      continue;
    }
    const ts = row['ts'];
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) {
      fold.invalidRows += 1;
      continue;
    }
    if (ts < since || ts > until) continue;
    const inputs = row['ranking_inputs'];
    if (!isRecord(inputs)) continue;
    fold.records += 1;
    const day = dayOf(ts);
    for (const [lane, value] of Object.entries(inputs)) {
      if (!LANE.test(lane) || !isRecord(value)) continue;
      const key = instantKey(ts, lane);
      let instant = fold.instants.get(key);
      if (instant === undefined) {
        instant = { ts, lane, day, yields: new Set(), empties: new Set(), latencies: new Set() };
        fold.instants.set(key, instant);
      }
      const yieldRate = rateValue(value['yield_rate']);
      if (yieldRate !== null) instant.yields.add(yieldRate);
      const emptyRate = rateValue(value['empty_rate']);
      if (emptyRate !== null) instant.empties.add(emptyRate);
      const latency = latencyValue(value['latency_s']);
      if (latency !== null) instant.latencies.add(latency);
    }
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring adverse ranking inputs only
// ---------------------------------------------------------------------------

export type RankingKind = 'yield-low' | 'empty-high' | 'latency-high';

export interface RankingCell {
  kind: RankingKind;
  lane: string;
  /** Decision instants whose field readings were all adverse. */
  adverse: number;
  /** Instants where the field carried at least one recorded value — the share denominator. */
  known: number;
  /** UTC days adverse instants were recorded on — recurrence evidence, not every sampled day. */
  days: string[];
  /** First and last adverse instant — the span of the adverse evidence, not the sampling window. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** Worst recorded value quoted inside the prompt (lowest yield, highest empty/latency). */
  extreme: number | null;
  /** The cross-lane median the latency bar was measured against (latency-high only). */
  fleetMedianSeconds: number | null;
  lowerBound: boolean;
}

const isoOrNull = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();

const daysText = (days: readonly string[]): string => {
  const shown = days.slice(0, MAX_PROMPT_DAYS).join(', ');
  return days.length > MAX_PROMPT_DAYS ? `${shown} (+${days.length - MAX_PROMPT_DAYS} more)` : shown;
};

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

/** The writer's own median convention (work_market.py): upper-middle of the sorted readings. */
const upperMedian = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

interface KindTally {
  adverse: number;
  known: number;
  /** UTC days an adverse instant was recorded on — the recurrence evidence, not every sampled day. */
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
  extreme: number | null;
}

const newTally = (): KindTally => ({ adverse: 0, known: 0, days: new Set(), firstMs: null, lastMs: null, extreme: null });

/**
 * Record one known instant against a kind tally. `extreme` is the
 * worst value the instant showed for the field and `extremeIsMin`
 * picks the fold direction — yield's worst is its lowest reading,
 * empty and latency their highest.
 */
const observe = (tally: KindTally, instant: LaneInstant, adverse: boolean, extreme: number, extremeIsMin: boolean): void => {
  tally.known += 1;
  if (adverse) {
    tally.adverse += 1;
    tally.days.add(instant.day);
    const atMs = instant.ts * 1000;
    tally.firstMs = tally.firstMs === null ? atMs : Math.min(tally.firstMs, atMs);
    tally.lastMs = tally.lastMs === null ? atMs : Math.max(tally.lastMs, atMs);
  }
  tally.extreme = tally.extreme === null ? extreme
    : extremeIsMin ? Math.min(tally.extreme, extreme)
    : Math.max(tally.extreme, extreme);
};

/**
 * Pure: the recurring cells the fold justifies. A (lane, kind) cell
 * emits only while its adverse instants reach RANKING_MIN_INSTANTS
 * across RANKING_MIN_DAYS distinct UTC days AND make up at least
 * RANKING_MIN_SHARE of the lane's known samples for that field.
 * latency-high additionally requires the instant's lane reading to
 * reach RANKING_LATENCY_FLEET_MULTIPLE times the cross-lane median
 * latency at that same ts (with RANKING_LATENCY_FLOOR_SECONDS as the
 * absolute floor) and at least two lanes carrying an unambiguous
 * latency reading — a one-lane fleet has no relative evidence.
 * Sorted by kind then lane — deterministic across refreshes.
 */
export function rankingCells(fold: RankingFold, lowerBound = false): RankingCell[] {
  // Per-ts cross-lane latency medians: a lane contributes its reading
  // only when the instant recorded exactly one distinct latency value —
  // a tick that disagreed with itself supplies no relative evidence.
  const byTs = new Map<number, Map<string, number>>();
  for (const instant of fold.instants.values()) {
    if (instant.latencies.size !== 1) continue;
    let lanes = byTs.get(instant.ts);
    if (lanes === undefined) { lanes = new Map(); byTs.set(instant.ts, lanes); }
    lanes.set(instant.lane, [...instant.latencies][0]!);
  }
  const medians = new Map<number, number>();
  for (const [ts, lanes] of byTs) {
    if (lanes.size < 2) continue;
    medians.set(ts, upperMedian([...lanes.values()]));
  }

  const yields = new Map<string, KindTally>();
  const empties = new Map<string, KindTally>();
  const latencies = new Map<string, KindTally>();
  const latencyMedians = new Map<string, number[]>();
  const tallyFor = (map: Map<string, KindTally>, lane: string): KindTally => {
    let tally = map.get(lane);
    if (tally === undefined) { tally = newTally(); map.set(lane, tally); }
    return tally;
  };

  for (const instant of fold.instants.values()) {
    if (instant.yields.size > 0) {
      const values = [...instant.yields];
      const adverse = values.every((v) => v < RANKING_YIELD_NEUTRAL);
      observe(tallyFor(yields, instant.lane), instant, adverse, Math.min(...values), true);
    }
    if (instant.empties.size > 0) {
      const values = [...instant.empties];
      const adverse = values.every((v) => v >= VERDICT_LOW_EMPTY_RATE);
      observe(tallyFor(empties, instant.lane), instant, adverse, Math.max(...values), false);
    }
    const median = medians.get(instant.ts);
    if (median !== undefined && instant.latencies.size === 1) {
      const value = [...instant.latencies][0]!;
      const bar = Math.max(RANKING_LATENCY_FLOOR_SECONDS, RANKING_LATENCY_FLEET_MULTIPLE * median);
      const adverse = value >= bar;
      observe(tallyFor(latencies, instant.lane), instant, adverse, value, false);
      let seen = latencyMedians.get(instant.lane);
      if (seen === undefined) { seen = []; latencyMedians.set(instant.lane, seen); }
      if (!seen.includes(median)) seen.push(median);
    }
  }

  const cells: RankingCell[] = [];
  const push = (kind: RankingKind, lane: string, tally: KindTally, fleetMedian: number | null): void => {
    if (tally.adverse < RANKING_MIN_INSTANTS || tally.days.size < RANKING_MIN_DAYS) return;
    if (tally.known === 0 || tally.adverse / tally.known < RANKING_MIN_SHARE) return;
    cells.push({
      kind, lane, adverse: tally.adverse, known: tally.known,
      days: [...tally.days].sort(),
      firstSeen: isoOrNull(tally.firstMs), lastSeen: isoOrNull(tally.lastMs),
      extreme: tally.extreme, fleetMedianSeconds: fleetMedian, lowerBound,
    });
  };
  for (const [lane, tally] of yields) push('yield-low', lane, tally, null);
  for (const [lane, tally] of empties) push('empty-high', lane, tally, null);
  for (const [lane, tally] of latencies) {
    const seen = latencyMedians.get(lane) ?? [];
    push('latency-high', lane, tally, seen.length > 0 ? upperMedian(seen) : null);
  }
  return cells.sort((a, b) => a.kind.localeCompare(b.kind) || a.lane.localeCompare(b.lane));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is metrics/work-market.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): dispatchd\'s market_metric appends one work-market.v1 route_decision row per evaluated ready job each tick, and each row\'s ranking_inputs records the market\'s per-lane view at that instant — running, target, quota, empty_rate, yield_rate, cost_class, latency_s, latency_source, posture, spend_down and fit — computed once per tick by contrib/mac/work_market.py lane_view() and consumed by choose()\'s eligible-lane sort (empty_rate, then -yield_rate, then cost, quota headroom, then latency_s break the remaining ties). Rows of one tick share its timestamp, so the fold counts one market snapshot per (tick, lane). `phm route explain --json` reads only the newest row\'s ranking_inputs for its per-lane view (src/core/queue/route-explain.ts) — until this feed no fold turned the recorded ranking inputs into trend work; the eligibility-side rejection codes already reach the unfed feed\'s cells.';

const PINNED_NOTE = ' contrib/mac/work_market.py and contrib/mac/dispatchd.py are pinned dispatcher machinery: a fix there needs Security review and re-pin before install — prefer evidence-backed changes in this repository\'s src/ where the cause lives (the lane advertisement writers, the outcome and telemetry producers the market\'s inputs derive from, the router weight and outcome folds), and document pinned-side findings for the owner rather than working around them.';

const NO_CHANGE = 'If the window has rolled forward, the condition was a one-off stretch the fleet recovered from, the recorded values trace to a deliberate operator state (a held lane, a retired executor, a quota window that reset, free_until or host_declared posture, a maintenance pause) or owner-only cause (credentials, billing, host capacity, the host adaptive controller\'s signal, pinned dispatch machinery), or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const pct = (part: number, whole: number): string =>
  whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : 'unknown';

const cellDays = (cell: RankingCell): string =>
  `across ${cell.days.length} UTC day(s) (${daysText(cell.days)})`;

const KIND_GUIDANCE: Record<RankingKind, { title: (lane: string) => string; lead: (lane: string, cell: RankingCell) => string; meaning: string; hunt: string }> = {
  'yield-low': {
    title: (lane) => `Work market keeps ranking lane ${lane} below its neutral yield input`,
    lead: (lane, cell) =>
      `Phantom's work market keeps recording a below-neutral yield_rate for lane '${lane}' — ${cell.adverse} of its ${cell.known} known ranking-input samples inside the 7-day window (${pct(cell.adverse, cell.known)}) ${cellDays(cell)}, the self-improvement work this backlog exists for.`,
    meaning:
      `yield_rate is the host adaptive controller's per-lane yield signal (queue/adaptive.json lanes.*.yield_rate, honored only while fresh within the writer's 300 s bound) — one of choose()'s eligible-lane sort keys, ranked as -(yield_rate or 0.5), so a recorded value below 0.5 sorts the lane strictly worse than a lane with no yield evidence at all. Nothing else in this repository reads the recorded yield_rate: the market ranks on it every tick and no fold has ever turned its persistent low readings into work.`,
    hunt:
      `Reconcile the recorded signal against this repository's own outcome evidence before changing anything: fold metrics/jobs.jsonl for the lane's finish/empty/merge tallies over the same window ('phm fleet lane-yield', 'phm jobs yield', the lane-empty-streak and empty-family readers in src/core/fleet/) and check whether the lane genuinely yields little — producers over-assigning it empty-prone work, executor failures, a hint mismatch — or whether the host signal itself is stale or miscalibrated (host-side ops machinery: document the finding for the owner rather than working around it). If the lane's own outcome evidence is healthy while the signal stays low, the signal is the suspect; if outcomes agree, the lane's work supply or executor is.`,
  },
  'empty-high': {
    title: (lane) => `Work market keeps rating lane ${lane} mostly empty`,
    lead: (lane, cell) =>
      `Phantom's work market keeps recording an empty_rate at the fleet's low-yield bar for lane '${lane}' — ${cell.adverse} of its ${cell.known} known ranking-input samples inside the 7-day window (${pct(cell.adverse, cell.known)}) ${cellDays(cell)}, the self-improvement work this backlog exists for.`,
    meaning:
      `empty_rate is the market's decision-time empty share: the host adaptive signal when fresh, otherwise the mean of the lane's last 20 finish rows in metrics/jobs.jsonl (the same 'empty' verdict the dispatcher's rollup computes). It is a choose() sort key ahead of yield_rate — a lane reading mostly-empty is demoted on every close ranking. The outcome-side folds (lane-empty-streak, lane-yield-verdict, empty-families, source-yield) recompute empties from the journals; this cell is the market's own recorded view of the same evidence, including the host adaptive override those folds cannot see.`,
    hunt:
      `First decide whether the recorded empty share is real: cross-check the lane's finish rows in metrics/jobs.jsonl for the same window (empty_class, exit_code, pool_error, wall_s) and the empty-family/source-yield folds for whether the empties cluster on one producer, one work class or one failure signature. Real empties argue the lane's job supply or executor — check what producers keep sending it (src= tags, preferred_lane hints, the router weight evidence) and whether the lane's own failures dominate. If the journal outcomes disagree with the market's reading, suspect the adaptive override or a stale signal window — host-side, documented for the owner.`,
  },
  'latency-high': {
    title: (lane) => `Work market keeps rating lane ${lane} far slower than the fleet`,
    lead: (lane, cell) =>
      `Phantom's work market keeps recording a latency_s far above the fleet median for lane '${lane}' — ${cell.adverse} of its ${cell.known} comparable ranking-input samples inside the 7-day window (${pct(cell.adverse, cell.known)}) ${cellDays(cell)}, the self-improvement work this backlog exists for.`,
    meaning:
      `latency_s is the market's recorded per-lane model latency — the host adaptive model_latency_s signal when fresh, otherwise the median of the lane's last 20 finish rows' model_s (phase) or session wall time, with latency_source naming which evidence produced it. It is choose()'s last sort key before lane order: a persistently slow lane loses every ranking it otherwise contests. The cell's bar is relative — the lane's reading reached at least ${RANKING_LATENCY_FLEET_MULTIPLE}x the cross-lane median latency measured at the same instant and at least ${RANKING_LATENCY_FLOOR_SECONDS} seconds absolutely — so a uniformly slow fleet never flags an average lane.`,
    hunt:
      `Check what the recorded latency actually measures: latency_source names the evidence (adaptive_model, model_phase or session_wall — quote the dominant source from the journal). Then find whether the lane genuinely runs slow — its configured models per tier (models.json readers in src/, the lane-auto-model evidence pipeline), the job-latency phase totals for its share of model-phase wall time, or whether one slow model family dominates its finishes. A lane that is slow because its model choice is wrong is a routing/catalog fix in this repository; a lane slow because the host's adaptive signal mis-measures is host-side evidence to document. If the window has rolled forward or the slowness traces to a deliberate model pick, report no-change.`,
  },
};

function rankingPrompt(cell: RankingCell): string {
  const lane = fieldText(cell.lane, MAX_NAME_CHARS);
  const kind = KIND_GUIDANCE[cell.kind];
  const stats = [
    `${cell.adverse} adverse of ${cell.known} known samples (${pct(cell.adverse, cell.known)})`,
    cellDays(cell),
    `first recorded ${cell.firstSeen ?? 'unknown'}, last ${cell.lastSeen ?? 'unknown'}`,
  ].join('; ');
  const extreme = cell.extreme === null ? '' :
    cell.kind === 'yield-low' ? ` Worst recorded yield_rate ${cell.extreme.toFixed(3)}.`
    : cell.kind === 'empty-high' ? ` Worst recorded empty_rate ${cell.extreme.toFixed(3)}.`
    : ` Worst recorded latency_s ${Math.round(cell.extreme)}s${cell.fleetMedianSeconds === null ? '' : ` against a fleet median near ${Math.round(cell.fleetMedianSeconds)}s`}.`;
  return [
    kind.lead(lane, cell),
    '',
    `${stats}.${extreme}${boundNote(cell.lowerBound)}`,
    '',
    kind.meaning,
    '',
    EVIDENCE,
    '',
    kind.hunt,
    '',
    `Fix what lives here — the producers, readers and routing evidence in this repository's src/ — rather than the pinned dispatcher copy; the market machinery itself is host ops code.${PINNED_NOTE} ${NO_CHANGE}`,
  ].join('\n');
}

const AREAS: Record<RankingKind, string> = {
  'yield-low': 'market-ranking',
  'empty-high': 'market-ranking',
  'latency-high': 'market-ranking',
};

function rankingItem(cell: RankingCell, repo: string): CloudBacklogItem {
  const identity = `${cell.kind}:${cell.lane}`;
  return {
    id: `market-ranking-${sha(identity)}`,
    title: KIND_GUIDANCE[cell.kind].title(cell.lane).slice(0, MAX_TITLE_CHARS),
    prompt: rankingPrompt(cell),
    area: AREAS[cell.kind],
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the work market's recurring adverse ranking
 * inputs. Total: a missing journal, another repository or any read or
 * fold failure yields no items rather than throwing into discovery.
 */
export async function marketRankingBacklogItems(opts: MarketRankingItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence runsRoot() applies: an absolute ASHLR_RUNS_DIR wins,
    // then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowHours = opts.windowHours ?? MARKET_RANKING_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, ROUTER_MARKET_LEDGER_RELATIVE);
    const tail = await readLedgerTail(path, MARKET_RANKING_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldRankingJournal(tail.text, nowMs, windowHours);
    if (fold.records === 0) return [];
    const cells = rankingCells(fold, tail.truncated);
    const limit = Math.max(1, Math.min(opts.limit ?? MARKET_RANKING_MAX_ITEMS, MARKET_RANKING_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => rankingItem(cell, repo));
  } catch {
    return [];
  }
}
