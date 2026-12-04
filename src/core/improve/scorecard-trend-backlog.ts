/**
 * Fleet scorecard history journal week-over-week regressions →
 * self-improvement backlog items.
 *
 * `snapshotScorecardIfDue` (src/core/fleet/scorecard.ts) appends one
 * ScorecardSnapshotRecord per window — '7d' and '30d' trailing views of
 * the same computeFleetScorecard fold — to the append-only,
 * monthly-partitioned ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl on a
 * self-throttled daily cadence — driven by the resident daemon's
 * scorecard-snapshot off-tick job on the self-improvement cadence and,
 * while the Verse fleet-history service is up, by its hourly
 * demand-driven maintenance. Until now the journal's only readers were
 * point-in-time surfaces:
 * `readScorecardTrend` feeding the Growth charts and the fleet-history
 * API, each answering what the trend looks like now, never what kept
 * getting worse. A fleet whose realized merges kept halving week over
 * week — or stopped landing entirely on a merge volume too small for
 * the halving bar to see — whose cost per merged change kept climbing,
 * whose recorded token spend per realized merge kept climbing on seats
 * that record no USD cost, whose cost join outgrew its per-proposal
 * read bound and left every cost figure degraded, whose judge calls
 * kept failing to verdict or stopped recording judgments while
 * proposals kept filing, whose proposals waited twice as long for
 * judgment or whose verdict waits doubled at the tail while the
 * median held, whose filed proposals increasingly carried no usable diff,
 * or whose proposal, lesson and verified-skill-card writers silently
 * stalled, or whose recorded jobs keep holding more memory·time each
 * or keep buying fewer merges per GB·hour of it, or whose newest
 * persisted eval resolve rate kept sliding, only ever
 * showed up inside a chart someone had to open — the self-improvement
 * loop's own north
 * star never became work. scorecardTrendBacklogItems folds each
 * sustained endpoint regression into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readScorecardHistory's
 *    bounded newest-first helper read (the same POSIX custody worker
 *    every other consumer uses); nothing is written and no command is
 *    run. A missing source yields no items; the reader never throws —
 *    a degraded read still returns the validated records it could
 *    prove, and any fold failure yields no items rather than throwing
 *    into discovery.
 *  - Endpoint comparison, never interpolation. A signal compares the
 *    window's newest snapshot against the newest snapshot at least
 *    SCORECARD_COMPARE_LAG_MS (7 days) older — two independently
 *    recorded measurements of the same trailing window, so the claim
 *    is "regressed versus the snapshot N days earlier", quoted with
 *    both dates. A window with fewer than SCORECARD_MIN_SERIES_POINTS
 *    snapshots or no point old enough to compare emits nothing.
 *  - Freshness is required. The newest snapshot must sit inside
 *    SCORECARD_FRESH_MS of the fold's clock — the writer appends at
 *    most daily from its daemon and Verse callers, so a staler newest
 *    point means the trend is frozen (daemon down or selfImprove off,
 *    console closed, host asleep, writer broken) and a frozen journal
 *    cannot evidence a current regression; it emits nothing rather
 *    than grading old data as today's news. A snapshot dated more than
 *    a day in the future is equally unusable.
 *  - Healthy endpoints only. Each scorecard section carries the
 *    sourceQuality of the ledger read it was computed from; a signal
 *    fires only when BOTH endpoints' section reads were 'healthy' and
 *    'complete' at snapshot time and both recorded values are finite
 *    numbers. null stays unknown — perMergedChangeUsd is null when the
 *    window merged nothing, realized/filed/lessons counts are null
 *    when their source was degraded — and degraded or missing sections
 *    never fabricate a comparison.
 *  - The bars are the fleet's own recurring-evidence convention. A
 *    merges-decline cell fires only when realized merges at least
 *    halved against a ≥SCORECARD_MERGES_BASELINE prior;
 *    merges-stall is its sub-baseline complement: it fires only when
 *    the prior endpoint recorded ≥SCORECARD_MERGES_STALL_BASELINE but
 *    under SCORECARD_MERGES_BASELINE realized merges (the band
 *    merges-decline cannot see, since newest 0 always satisfies its
 *    halving bar at ≥5), the newest recorded exactly zero, and the
 *    newest proposals.filed still cleared
 *    SCORECARD_PROPOSALS_BASELINE — intake continuing is what
 *    separates a dead merge pipeline from a quiet fleet, and dead
 *    intake remains proposals-stall's claim rather than
 *    double-reporting;
 *    capability-resolve-drop only when both endpoints' latest eval
 *    report carried ≥SCORECARD_CAPABILITY_MIN_TASKS tasks and the
 *    newest resolve rate fell ≥SCORECARD_CAPABILITY_DROP points to
 *    ≤SCORECARD_CAPABILITY_KEEP_RATIO of the prior's; cost-rise only
 *    on a ≥SCORECARD_COST_RISE_RATIO week-over-week rise from a positive
 *    baseline; token-spend-rise only when both endpoints recorded
 *    ≥SCORECARD_TOKEN_MIN_MERGES realized merges, a positive prior
 *    recorded-token-per-merge figure, and the newest reached
 *    ≥SCORECARD_COST_RISE_RATIO times it — the subscription-lane cost
 *    axis cost-rise cannot see, since lanes that record no costUsd
 *    still record token usage; cost-join-capped is the one recorded
 *    state flag: it emits when the newest endpoint's cost section
 *    carries capped:true — buildCostSection hit its
 *    MAX_COST_JOIN_PROPOSALS bound, so cost.* figures are partial or
 *    degraded exactly when merge volume is highest and every cost
 *    signal above goes dark — with the prior endpoint's flag quoted
 *    as context, under the same endpoint-pair, freshness and
 *    degraded-read rules; capability-unavailable is the sibling state
 *    flag for the capability section: it emits when the prior endpoint
 *    recorded state 'observed' and the newest recorded 'unavailable' —
 *    the eval report store lost its persisted reports ('missing') or
 *    its directory read threw ('degraded'), so capability-resolve-drop
 *    and every numeric capability read go dark while the section stays
 *    down and no sibling signal watches section availability — quoting
 *    both endpoints' state, the newest sourceQuality.sourceState and
 *    recorded reason and the prior's last persisted report, under the
 *    same endpoint-pair, freshness and degraded-read rules; the stall cells only when the newest count hit zero
 *    against their baselines — judge-stall additionally requires the
 *    newest proposals.filed to still clear SCORECARD_PROPOSALS_BASELINE,
 *    since intake continuing is what separates a dead verdict pipeline
 *    from a quiet fleet; judge-failure-rise only when both
 *    endpoints recorded ≥SCORECARD_JUDGE_MIN_CALLS judge calls and the
 *    failure rate jumped ≥SCORECARD_JUDGE_FAILURE_JUMP to at least
 *    SCORECARD_JUDGE_FAILURE_BAR; judge-verdicts-starved only when both
 *    endpoints recorded ≥SCORECARD_JUDGE_MIN_CALLS judge calls, the
 *    prior endpoint still landed ≥SCORECARD_VERDICTS_BASELINE real
 *    verdicts and the newest recorded zero — every 'judged' row a
 *    parse/network fallback, the terminal state a failure climb that
 *    stayed under the jump bar week over week reaches silently;
 *    judge-failure-class-flip only when both endpoints recorded
 *    ≥SCORECARD_JUDGE_MIN_CALLS judge calls and ≥SCORECARD_JUDGE_MIN_FAILURES
 *    recorded failures each and the ≥SCORECARD_FAILURE_CLASS_DOMINANT
 *    dominant failure class flipped parse↔network — the aggregate-rate
 *    and zero-verdict signals cannot see a class flip at a flat rate,
 *    yet parse-dominant (the judge's output contract drifted) and
 *    network-dominant (the verdict endpoint is unreachable) share no
 *    remediation;
 *    verdict-latency-rise only when both
 *    endpoints carried ≥SCORECARD_LATENCY_MIN_SAMPLES proposed→judged
 *    pairs, the prior median cleared SCORECARD_LATENCY_BASELINE_MS and
 *    the newest at least doubled it past SCORECARD_LATENCY_FLOOR_MS;
 *    verdict-latency-tail only when the same sample bars hold, the
 *    prior mean cleared SCORECARD_TAIL_BASELINE_MS, the newest mean
 *    at least doubled it past SCORECARD_TAIL_FLOOR_MS, and the newest
 *    mean reached ≥SCORECARD_TAIL_MEDIAN_RATIO× the newest median —
 *    the tail-divergence clause that keeps it a tail claim rather than
 *    a second read of the median signal's typical-wait move;
 *    verdict-pairing-starved only when the prior endpoint carried
 *    ≥SCORECARD_LATENCY_MIN_SAMPLES proposed→judged pairs, the newest
 *    recorded zero while its 'judged' calls still cleared
 *    SCORECARD_JUDGE_MIN_CALLS and its filed proposals still cleared
 *    SCORECARD_PROPOSALS_BASELINE — the join itself broke, the one
 *    state that takes every latency signal dark at once;
 *    partial-capture-rise only when both endpoints filed ≥
 *    SCORECARD_PARTIAL_MIN_FILED proposals, the newest held ≥
 *    SCORECARD_PARTIAL_MIN_COUNT partials, and the partial share jumped
 *    ≥SCORECARD_PARTIAL_SHARE_JUMP to at least
 *    SCORECARD_PARTIAL_SHARE_BAR; memory-footprint-rise only when both
 *    endpoints recorded ≥SCORECARD_MEMORY_MIN_JOBS memory-accounted
 *    jobs, the prior window's total RSS·hours was positive, and the
 *    newest per-job RSS·hours reached ≥SCORECARD_MEMORY_RISE_RATIO
 *    times the prior's; memory-efficiency-drop only when both
 *    endpoints recorded ≥SCORECARD_MEMORY_MIN_JOBS memory-accounted
 *    jobs, the prior endpoint landed ≥SCORECARD_MEMORY_MIN_IMPACT
 *    realized merges among them, both endpoints' impact, rssGbHours
 *    and jobs siblings recorded, and the newest impactPerGbHour —
 *    recorded merges per GB·hour of job memory — fell to at most
 *    1/SCORECARD_MEMORY_RISE_RATIO of the prior's, the yield-axis
 *    complement footprint-rise cannot see when job volume grows
 *    proportionally with spend; skill-cards-stall fires when the prior
 *    endpoint recorded ≥SCORECARD_SKILL_CARDS_BASELINE
 *    'skill-library:written' rows and the newest recorded zero —
 *    verified-skill-card minting is the positive-side twin of
 *    lessons-stall. Improvements, flat moves and
 *    recoveries emit nothing.
 *  - The byEngine split folds per (engine, model) cell under the same
 *    endpoint rules. computeFleetScorecard writes byEngine only when
 *    the decisions+proposal+identity attribution join succeeded, so a
 *    non-empty validated split is itself the health proof; each cell
 *    item names its engine and model and ids hash the cell identity —
 *    `fleet-scorecard-<window>-<engine-signal>-<hash>` — so a second
 *    engine regressing behind an existing item still becomes work,
 *    and a recovered cell simply stops re-adding. engine-merge-stall
 *    fires when a cell that recorded ≥ENGINE_MERGE_PRIOR_MIN realized
 *    merges at the prior endpoint still dispatched ≥
 *    ENGINE_DISPATCH_MIN proposals at the newest yet recorded zero
 *    realized merges; engine-cost-rise fires when a cell's realized
 *    merges stayed ≥ENGINE_COST_MIN_MERGES at both endpoints and its
 *    cost per realized merge rose ≥SCORECARD_COST_RISE_RATIO from a
 *    positive baseline; engine-token-spend-rise fires when a cell's
 *    realized merges stayed ≥ENGINE_TOKEN_MIN_MERGES at both
 *    endpoints, both endpoints carried the cell's tokensIn/tokensOut
 *    fields, a positive prior recorded-token-per-merge figure
 *    existed, and the newest reached ≥SCORECARD_COST_RISE_RATIO
 *    times it — the per-lane read of the subscription-seat token
 *    axis engine-cost-rise cannot see, since seats recording no
 *    costUsd still record token usage, and snapshots predating the
 *    token fields simply never fire it. At most ENGINE_CELL_MAX
 *    offenders emit per (window, signal), strongest continued spend
 *    first.
 *  - Degradation is stated, never hidden. When the bounded read
 *    stopped early, skipped invalid rows or hit unreadable partition
 *    files, every prompt says so — endpoint values remain recorded
 *    figures but interior history may be incomplete.
 *  - Fleet machinery only: the journal describes this install's fleet
 *    scorecard and carries no repository column, so items emit only
 *    for the fleet's own repository — the same last-segment rule the
 *    sibling fleet-evidence sources apply. Scalar item ids name the
 *    (window, signal) cell — `fleet-scorecard-<window>-<signal>` —
 *    never the counts, so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; shifted values do
 *    not spawn twin items, and a signal that recovers simply stops
 *    re-adding. Engine cells name their (engine, model) identity in
 *    the id hash instead, so each regressing lane keeps its own item.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  readScorecardHistory,
  type ScorecardHistoryReadResult,
  type ScorecardSnapshotRecord,
} from '../fleet/scorecard-history.js';
import type { ScorecardWindow } from '../fleet/scorecard.js';

/** Most items one call may emit; the scalar signals and per-engine cells share the cap. */
export const SCORECARD_TREND_MAX_ITEMS = 6;
const SCORECARD_TREND_ITEM_HARD_MAX = 12;
/**
 * Records requested per read. Each daily snapshot pass appends one
 * record per window, so 160 records cover roughly 80 days of both
 * windows — far deeper than the 7-day comparison lag needs while
 * staying inside the reader's own bounds.
 */
export const SCORECARD_HISTORY_LIMIT = 160;
/** The newest snapshot must be this fresh for its window to speak. */
const SCORECARD_FRESH_MS = 48 * 60 * 60 * 1000;
/** A snapshot dated further than this ahead of the fold clock is unusable. */
const SCORECARD_FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;
/** Baseline must be at least this much older than the newest snapshot. */
const SCORECARD_COMPARE_LAG_MS = 7 * 24 * 60 * 60 * 1000;
/** Minimum snapshots in a window series before it can evidence a trend. */
const SCORECARD_MIN_SERIES_POINTS = 3;
/** Realized-merge baseline the halving bar is measured against. */
const SCORECARD_MERGES_BASELINE = 5;
/**
 * Realized-merge prior baseline the stall bar is measured against. Kept
 * under SCORECARD_MERGES_BASELINE on purpose: merges-decline owns every
 * ≥5-prior collapse (newest 0 satisfies its halving bar), so this cell
 * exists only for the sub-baseline band where a fleet landing 3–4
 * merges per window can stop landing entirely without any signal.
 */
const SCORECARD_MERGES_STALL_BASELINE = 3;
/** Tasks each endpoint's latest eval report must record before its resolve rate can speak. */
const SCORECARD_CAPABILITY_MIN_TASKS = 20;
/** Absolute resolveRate drop (fraction) that counts as a regression. */
const SCORECARD_CAPABILITY_DROP = 0.1;
/** Newest resolveRate must also fall to at most this share of the prior's. */
const SCORECARD_CAPABILITY_KEEP_RATIO = 0.7;
/** Filed-proposal baseline the stall bar is measured against. */
const SCORECARD_PROPOSALS_BASELINE = 3;
/** Rejection-lesson baseline the stall bar is measured against. */
const SCORECARD_LESSONS_BASELINE = 2;
/**
 * Verified-skill-card baseline the stall bar is measured against. Cards
 * mint at most one per applied proposal that clears the whole post-merge
 * credit-release chain, so they are far rarer than rejection lessons: a
 * single recorded 'skill-library:written' row proves minting worked end
 * to end, and the newest===0 arm keeps the cell a stall question rather
 * than a verdict.
 */
const SCORECARD_SKILL_CARDS_BASELINE = 1;
/** Cost-per-merge rise ratio that counts as a regression. */
const SCORECARD_COST_RISE_RATIO = 1.5;
/** Realized merges each endpoint must record before recorded tokens per merge can speak. */
const SCORECARD_TOKEN_MIN_MERGES = 3;
/** Judge calls each endpoint must record before its failure rate can speak. */
const SCORECARD_JUDGE_MIN_CALLS = 10;
/** Newest judge failureRate floor — below it the fleet's verdicts mostly land. */
const SCORECARD_JUDGE_FAILURE_BAR = 0.25;
/** Week-over-week failureRate jump (fraction) that counts as a regression. */
const SCORECARD_JUDGE_FAILURE_JUMP = 0.15;
/**
 * Real verdicts the prior endpoint must land before a zero-verdict
 * newest endpoint can claim a starve — one recorded judgment proves
 * the verdict path worked end to end at baseline time.
 */
const SCORECARD_VERDICTS_BASELINE = 1;
/**
 * Recorded judge failures each endpoint must carry before its
 * parse/network mix can speak — at 5, a ≥70% dominant share means
 * ≥4-vs-≤1 recorded rows rather than a coin flip on thin evidence.
 */
const SCORECARD_JUDGE_MIN_FAILURES = 5;
/**
 * Share of an endpoint's recorded judge failures one failure class
 * (parse or network) must hold to count as the endpoint's dominant
 * class — the class-flip signal's both-sides bar.
 */
const SCORECARD_FAILURE_CLASS_DOMINANT = 0.7;
/** Proposed→judged pairs each endpoint must carry before its median can speak. */
const SCORECARD_LATENCY_MIN_SAMPLES = 8;
/** Prior-endpoint median floor — below it the absolute move is noise. */
const SCORECARD_LATENCY_BASELINE_MS = 30 * 60 * 1000;
/** Newest-median doubling that counts as a regression. */
const SCORECARD_LATENCY_RISE_RATIO = 2;
/** Newest-median absolute floor — sub-4h verdict latency is fleet-healthy. */
const SCORECARD_LATENCY_FLOOR_MS = 4 * 60 * 60 * 1000;
/** Prior-endpoint mean floor — below it the absolute tail move is noise. */
const SCORECARD_TAIL_BASELINE_MS = 60 * 60 * 1000;
/** Newest-mean doubling that counts as a regression. */
const SCORECARD_TAIL_RISE_RATIO = 2;
/** Newest-mean absolute floor — a 12h average verdict wait is pathological. */
const SCORECARD_TAIL_FLOOR_MS = 12 * 60 * 60 * 1000;
/** Newest mean must reach this multiple of the newest median — the tail-divergence clause. */
const SCORECARD_TAIL_MEDIAN_RATIO = 3;
/** Filed proposals each endpoint must record before the partial share can speak. */
const SCORECARD_PARTIAL_MIN_FILED = 5;
/** Newest-endpoint partial count floor — one stray capture gap is not a trend. */
const SCORECARD_PARTIAL_MIN_COUNT = 3;
/** Newest partial share (partial/filed) floor. */
const SCORECARD_PARTIAL_SHARE_BAR = 0.4;
/** Week-over-week partial-share jump (fraction) that counts as a regression. */
const SCORECARD_PARTIAL_SHARE_JUMP = 0.2;
/** Recorded jobs each endpoint must carry before per-job memory can speak. */
const SCORECARD_MEMORY_MIN_JOBS = 5;
/** Per-job RSS·hour rise ratio that counts as a regression. */
const SCORECARD_MEMORY_RISE_RATIO = 1.5;
/**
 * Realized merges among memory-accounted jobs the prior endpoint must
 * record before its merges-per-GB·hour yield can speak — the same
 * small-volume bar the token and engine merge signals use, since a
 * ratio built on one recorded merge is that merge's idiosyncrasy.
 */
const SCORECARD_MEMORY_MIN_IMPACT = 3;
/** Realized merges a byEngine cell must record at the prior endpoint before a stall can speak. */
const ENGINE_MERGE_PRIOR_MIN = 3;
/** Continued dispatches a stalled byEngine cell must still record at the newest endpoint. */
const ENGINE_DISPATCH_MIN = 3;
/** Realized merges a byEngine cell must record at BOTH endpoints before its cost ratio can speak. */
const ENGINE_COST_MIN_MERGES = 3;
/** Realized merges a byEngine cell must record at both endpoints before its token ratio can speak. */
const ENGINE_TOKEN_MIN_MERGES = 3;
/** Offending byEngine cells emitted per (window, signal); the rest wait for next passes. */
const ENGINE_CELL_MAX = 3;
/** Backlog title cap mirrored from validBacklogItem. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: scorecard evidence is this repo's machinery. */
const FLEET_REPO = 'ashlrai/phantom';
const DAY_MS = 24 * 60 * 60 * 1000;

const WINDOWS: readonly ScorecardWindow[] = ['7d', '30d'];

export interface ScorecardTrendItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Injected history read result (tests); skips the journal read when set. */
  history?: ScorecardHistoryReadResult;
  /** Most items one call emits (default SCORECARD_TREND_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring freshness and snapshot dates (default: now). */
  now?: Date;
}

/** One validated snapshot point inside a window series, ascending by ts. */
interface SeriesPoint {
  tsMs: number;
  ts: string;
  record: ScorecardSnapshotRecord;
}

/** The recorded section value at one endpoint, or undefined when unusable. */
type EndpointValue = number | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isScorecardWindow(value: unknown): value is ScorecardWindow {
  return value === '7d' || value === '30d';
}

/**
 * The section's recorded field when the section's own source read was
 * healthy and complete at snapshot time and the field is a finite
 * number; undefined otherwise — missing section, degraded or
 * incomplete sourceQuality, null (the writer's unknown) and non-number
 * shapes all collapse to "cannot compare", never a fabricated value.
 */
function endpointValue(record: ScorecardSnapshotRecord, section: string, field: string): EndpointValue {
  const scorecard: unknown = record.scorecard;
  if (!isRecord(scorecard)) return undefined;
  const body = scorecard[section];
  if (!isRecord(body)) return undefined;
  const sq = body['sourceQuality'];
  if (!isRecord(sq) || sq['sourceState'] !== 'healthy' || sq['complete'] !== true) return undefined;
  // `field` may descend ('failures.total') so a signal's evidence line can
  // quote a nested count the same healthy+complete gate already cleared.
  let value: unknown = body;
  for (const key of field.split('.')) {
    if (!isRecord(value)) return undefined;
    value = value[key];
  }
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * The capability section's newest persisted eval report when the
 * section was observed with a healthy, complete source read at
 * snapshot time; undefined otherwise — the same collapse endpointValue
 * applies, plus the 'observed' state gate, since an unavailable
 * section has no report whose engine or date could be quoted.
 */
function capabilityLatest(record: ScorecardSnapshotRecord): Record<string, unknown> | undefined {
  const scorecard: unknown = record.scorecard;
  if (!isRecord(scorecard)) return undefined;
  const body = scorecard['capability'];
  if (!isRecord(body) || body['state'] !== 'observed') return undefined;
  const sq = body['sourceQuality'];
  if (!isRecord(sq) || sq['sourceState'] !== 'healthy' || sq['complete'] !== true) return undefined;
  const latest = body['latest'];
  return isRecord(latest) ? latest : undefined;
}

/**
 * Pure: dedupe the newest-first record stream into per-window ascending
 * series. The writer stamps both windows with one ts per pass, so the
 * dedupe key is (ts, window); records failing the writer's own contract
 * — unparseable ts, foreign window, non-object scorecard — drop like
 * the reader's malformed-line handling.
 */
export function scorecardSeries(records: readonly ScorecardSnapshotRecord[]): Map<ScorecardWindow, SeriesPoint[]> {
  const seen = new Set<string>();
  const byWindow = new Map<ScorecardWindow, SeriesPoint[]>();
  for (const record of records) {
    if (!isRecord(record) || typeof record.ts !== 'string' || !isScorecardWindow(record.window) ||
      !isRecord(record.scorecard)) continue;
    const tsMs = Date.parse(record.ts);
    if (!Number.isFinite(tsMs)) continue;
    const key = `${record.ts}${record.window}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const list = byWindow.get(record.window) ?? [];
    list.push({ tsMs, ts: record.ts, record });
    byWindow.set(record.window, list);
  }
  for (const list of byWindow.values()) list.sort((a, b) => a.tsMs - b.tsMs);
  return byWindow;
}

function utcDay(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

function usd(value: number): string {
  return `$${Number(value.toPrecision(4))}`;
}

/** Millisecond durations quoted the way an investigator reads them. */
function duration(ms: number): string {
  if (ms >= DAY_MS) return `${Number((ms / DAY_MS).toPrecision(3))}d`;
  if (ms >= 60 * 60 * 1000) return `${Number((ms / (60 * 60 * 1000)).toPrecision(3))}h`;
  if (ms >= 60 * 1000) return `${Math.round(ms / (60 * 1000))}min`;
  return `${Math.round(ms / 1000)}s`;
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

/** GB·hour magnitudes quoted the way an investigator reads them; NaN stays 'unknown'. */
function gbHours(value: number): string {
  return Number.isFinite(value) ? `${Number(value.toPrecision(3))}` : 'unknown';
}

/** Merges-per-GB·hour yield figures quoted the way an investigator reads them; NaN stays 'unknown'. */
function perGbHour(value: number): string {
  return Number.isFinite(value) ? `${Number(value.toPrecision(3))}` : 'unknown';
}

/** Token counts quoted compactly the way an investigator reads them. */
function tokens(value: number): string {
  if (!Number.isFinite(value)) return 'unknown';
  if (value >= 1e9) return `${Number((value / 1e9).toPrecision(3))}B`;
  if (value >= 1e6) return `${Number((value / 1e6).toPrecision(3))}M`;
  if (value >= 1e3) return `${Number((value / 1e3).toPrecision(3))}k`;
  return `${Math.round(value)}`;
}

/**
 * Sibling fields a multi-field signal's bar and evidence line need, read
 * through the same healthy+complete endpoint gate as the compared field.
 * Every reader returns undefined on absent or non-number evidence — the
 * same collapse endpointValue applies — so a guard can never mistake a
 * missing count for a zero.
 */
const judgeCalls = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'judge', 'calls');
const judgeFailures = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'judge', 'failures.total');
const judgeFailuresNetwork = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'judge', 'failures.network');
const latencySamples = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'latency', 'sampleSize');
const latencyMedian = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'latency', 'dispatchToVerdictMsMedian');
const proposalFiled = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'proposals', 'filed');
const memoryJobs = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'memory', 'jobs');
const memoryRssGbHours = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'memory', 'rssGbHours');
const memoryImpact = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'memory', 'impact');
const capabilityTotal = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'capability', 'latest.total');
const capabilityResolved = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'capability', 'latest.resolved');
const costMergedChanges = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'cost', 'mergedChanges');
const costTokensIn = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'cost', 'totalTokensIn');
const costTokensOut = (record: ScorecardSnapshotRecord): EndpointValue =>
  endpointValue(record, 'cost', 'totalTokensOut');
/** Post-fires the guard proved the sibling count defined; 'unknown' can never print. */
const shown = (value: EndpointValue): string => (value === undefined ? 'unknown' : String(value));

/**
 * Recorded token spend per realized merge at one endpoint — the
 * subscription-lane cost axis cost.perMergedChangeUsd cannot see, since
 * seats that record no costUsd still record token usage on their
 * 'proposed' decision rows. Undefined when any input is absent (the
 * same collapse endpointValue applies) or the merge denominator is
 * zero — never a fabricated division.
 */
function recordedTokensPerMerge(record: ScorecardSnapshotRecord): EndpointValue {
  const merged = costMergedChanges(record);
  const tokensIn = costTokensIn(record);
  const tokensOut = costTokensOut(record);
  if (merged === undefined || tokensIn === undefined || tokensOut === undefined || merged <= 0) {
    return undefined;
  }
  return (tokensIn + tokensOut) / merged;
}

/**
 * The cost section's recorded join-cap flag — true only when
 * buildCostSection hit MAX_COST_JOIN_PROPOSALS. Unlike every other cost
 * read this flag must NOT pass through the healthy+complete gate: the
 * writer degrades the section's sourceQuality precisely because it
 * capped (or a per-proposal read failed), so endpointValue would hide
 * the one recorded state that says why every cost figure went dark.
 * Absent or non-boolean collapses to undefined — the same "cannot
 * compare" collapse.
 */
function costJoinCapped(record: ScorecardSnapshotRecord): boolean | undefined {
  const scorecard: unknown = record.scorecard;
  if (!isRecord(scorecard)) return undefined;
  const body = scorecard['cost'];
  if (!isRecord(body)) return undefined;
  const capped = body['capped'];
  return typeof capped === 'boolean' ? capped : undefined;
}

/**
 * The cost section's recorded sourceQuality reasons at one endpoint —
 * 'cost-join-capped' vs 'cost-join-degraded' tell a bound hit apart
 * from per-proposal read failures under the same capped flag. Strings
 * only; absent collapses to '' so the evidence line can omit it.
 */
function costDegradedReasons(record: ScorecardSnapshotRecord): string {
  const scorecard: unknown = record.scorecard;
  if (!isRecord(scorecard)) return '';
  const body = scorecard['cost'];
  if (!isRecord(body)) return '';
  const sq = body['sourceQuality'];
  if (!isRecord(sq)) return '';
  const reasons = sq['reasons'];
  return Array.isArray(reasons)
    ? reasons.filter((reason): reason is string => typeof reason === 'string').join(', ')
    : '';
}

/** The capability section's recorded availability at one endpoint. */
interface CapabilityAvailability {
  state: 'observed' | 'unavailable';
  /** The section's own sourceQuality.sourceState — 'missing' vs 'degraded' splits the two unavailable shapes. */
  sourceState: string;
  /** The writer's recorded reason, flattened and capped; 'no reason recorded' when absent. */
  reason: string;
}

/**
 * The capability section's recorded availability at one endpoint —
 * buildCapabilitySection's own state flag plus the unavailable shape's
 * sourceQuality.sourceState and reason. Unlike every numeric read this
 * must NOT pass through the healthy+complete gate: an 'unavailable'
 * section's degraded or missing sourceQuality IS the evidence (the same
 * collapse costJoinCapped applies to cost.capped), so endpointValue
 * would hide exactly the state this signal exists to quote. Absent or
 * non-conforming sections collapse to undefined — never a guess.
 */
function capabilityAvailability(record: ScorecardSnapshotRecord): CapabilityAvailability | undefined {
  const scorecard: unknown = record.scorecard;
  if (!isRecord(scorecard)) return undefined;
  const body = scorecard['capability'];
  if (!isRecord(body)) return undefined;
  const state = body['state'];
  if (state !== 'observed' && state !== 'unavailable') return undefined;
  const sq = body['sourceQuality'];
  const sourceState = isRecord(sq) && typeof sq['sourceState'] === 'string'
    ? sq['sourceState']
    : 'unknown';
  const rawReason = body['reason'];
  const reason = typeof rawReason === 'string' && rawReason.trim() !== ''
    ? rawReason.replace(/\s+/g, ' ').trim().slice(0, 200)
    : 'no reason recorded';
  return { state, sourceState, reason };
}

/**
 * One endpoint's latest-report label for the capability evidence line:
 * resolved/total tasks, engine and the report's own run date — the
 * figures that tell two different persisted bench reports apart. Every
 * absent or non-string part degrades to 'unknown', never a guess.
 */
function capabilityReportLabel(record: ScorecardSnapshotRecord): string {
  const latest = capabilityLatest(record);
  if (latest === undefined) return 'latest report unknown';
  const engine = typeof latest['engine'] === 'string' && latest['engine'] !== ''
    ? latest['engine']
    : 'engine unknown';
  const total = capabilityTotal(record);
  const resolved = capabilityResolved(record);
  const tasks = total !== undefined && resolved !== undefined
    ? `${resolved}/${total} tasks`
    : 'task counts unknown';
  const ts = typeof latest['ts'] === 'string' ? Date.parse(latest['ts']) : Number.NaN;
  const day = Number.isFinite(ts) ? `report ${utcDay(ts)}` : 'report date unknown';
  return `${tasks} via ${engine}, ${day}`;
}

function degradedNote(history: ScorecardHistoryReadResult): string[] {
  const bits: string[] = [];
  if (history.complete === false) {
    const reasons = Array.isArray(history.stopReasons)
      ? history.stopReasons.filter((reason) => typeof reason === 'string')
      : [];
    bits.push(`the bounded read stopped early${reasons.length > 0 ? ` (${reasons.join(', ')})` : ''}`);
  }
  if (Number.isInteger(history.unreadableFiles) && history.unreadableFiles > 0) {
    bits.push(`${history.unreadableFiles} partition file(s) unreadable`);
  }
  if (Number.isInteger(history.invalidRows) && history.invalidRows > 0) {
    bits.push(`${history.invalidRows} invalid row(s) skipped`);
  }
  if (bits.length === 0) return [];
  return [
    `The retained history read was degraded — ${bits.join('; ')}. Endpoint values are recorded figures, but interior history may be incomplete.`,
    '',
  ];
}

interface SignalEvaluation {
  prior: SeriesPoint;
  newest: SeriesPoint;
  priorValue: number;
  newestValue: number;
}

interface SignalSpec {
  /** Closed cell key; the item id is `fleet-scorecard-<window>-<key>`. */
  key: string;
  section: string;
  field: string;
  /** The scorecard section's own name as the prompts quote it. */
  sectionName: string;
  fires(evaln: SignalEvaluation): boolean;
  /** One evidence bullet quoting both recorded endpoints. */
  evidenceLine(evaln: SignalEvaluation, window: ScorecardWindow): string;
  /** Investigation framing naming the owning machinery. */
  body: string;
  title(window: ScorecardWindow): string;
}

const SIGNALS: readonly SignalSpec[] = [
  {
    key: 'merges-decline',
    section: 'merges',
    field: 'realized',
    sectionName: 'merges',
    fires: ({ priorValue, newestValue }) =>
      priorValue >= SCORECARD_MERGES_BASELINE && newestValue * 2 <= priorValue,
    evidenceLine: ({ priorValue, newestValue, prior, newest }, window) =>
      `- ${window} realized merges: ${priorValue} (${utcDay(prior.tsMs)}) → ${newestValue} (${utcDay(newest.tsMs)}) — at least halved against the ≥${SCORECARD_MERGES_BASELINE} baseline bar.`,
    body: `realized merges are decision rows correlated to authenticated realized-merge proposals — computeFleetScorecard in src/core/fleet/scorecard.ts over the proposals and decisions ledgers. A halving week over week means the fleet's merge throughput, the north star this scorecard exists to track, is falling. Find what slowed realized merges: dispatch outcomes in the jobs ledger, review blocks, CI baseline failures, merge-queue stalls, or an intentional throttle. The same journal feeds the Growth charts and the fleet-history API; \`phm fleet scorecard\` shows the live window.`,
    title: (window) => `Fleet scorecard ${window}: realized merges at least halved week over week`,
  },
  {
    key: 'merges-stall',
    section: 'merges',
    field: 'realized',
    sectionName: 'merges',
    fires: ({ newest, priorValue, newestValue }) => {
      const newestFiled = proposalFiled(newest.record);
      return priorValue >= SCORECARD_MERGES_STALL_BASELINE &&
        priorValue < SCORECARD_MERGES_BASELINE &&
        newestValue === 0 &&
        newestFiled !== undefined && newestFiled >= SCORECARD_PROPOSALS_BASELINE;
    },
    evidenceLine: ({ prior, newest, priorValue, newestValue }, window) =>
      `- ${window} realized merges: ${priorValue} (${utcDay(prior.tsMs)}) → ${newestValue} (${utcDay(newest.tsMs)}) — zero authenticated merges against the ≥${SCORECARD_MERGES_STALL_BASELINE} prior baseline, under merges-decline's ≥${SCORECARD_MERGES_BASELINE} bar so the halving signal cannot see this collapse, while ${shown(proposalFiled(newest.record))} proposal(s) still filed at the newest endpoint.`,
    body: `merges.realized is the count of authenticated realized-merge witnesses inside the window — buildMergesSection (src/core/fleet/scorecard.ts) joins the proposal store's realized-merge evidence (authenticatedRealizedMergeOf/canonicalRealizedMergeIdentity in src/core/inbox/realized-merge.ts) against the decisions ledger, so a recorded zero means no witnessed merge landed, not merely that merges went uncounted. Zero after a ≥${SCORECARD_MERGES_STALL_BASELINE}-merge baseline while proposals keep filing means the merge pipeline produced nothing for the whole window — separate the causes on the same snapshots: judge.verdicts and judge.failureRate show whether proposals are still reaching 'ship' verdicts (every proposal rejected at the verdict step is a healthy filter, not a stall — check the decisions ledger's 'judged' rows), the merge path itself shows whether 'ship' verdicts are converting (the inbox merge gate's autoMergeProposal gates in src/core/inbox/merge.ts, the auto-merge pass in src/core/fleet/automerge-pass.ts and the standing merge pass in src/core/fleet/standing-merge-pass.ts), and merges.sourceQuality plus the recorded reasons show whether realized-merge witnessing itself degraded ('duplicate-canonical-realized-merge-identity' nulls the whole section — scorecard-source-backlog owns that claim). Prior endpoints at ≥${SCORECARD_MERGES_BASELINE} merges are merges-decline's claim — newest 0 satisfies its halving bar — so this cell exists only for the sub-baseline band where a smaller fleet's merge pipeline can die silently. \`phm fleet scorecard\` shows the live window.`,
    title: (window) => `Fleet scorecard ${window}: realized merges fell to zero week over week`,
  },
  {
    key: 'capability-resolve-drop',
    section: 'capability',
    field: 'latest.resolveRate',
    sectionName: 'capability',
    fires: ({ prior, newest, priorValue, newestValue }) => {
      const priorTotal = capabilityTotal(prior.record);
      const newestTotal = capabilityTotal(newest.record);
      return priorTotal !== undefined && newestTotal !== undefined &&
        priorTotal >= SCORECARD_CAPABILITY_MIN_TASKS &&
        newestTotal >= SCORECARD_CAPABILITY_MIN_TASKS &&
        newestValue <= priorValue - SCORECARD_CAPABILITY_DROP &&
        newestValue <= priorValue * SCORECARD_CAPABILITY_KEEP_RATIO;
    },
    evidenceLine: ({ prior, newest, priorValue, newestValue }, window) =>
      `- ${window} capability latest eval resolve rate: ${pct(priorValue)} — ${capabilityReportLabel(prior.record)} (snapshot ${utcDay(prior.tsMs)}) → ${pct(newestValue)} — ${capabilityReportLabel(newest.record)} (snapshot ${utcDay(newest.tsMs)}) — down ≥${Math.round(SCORECARD_CAPABILITY_DROP * 100)} points to ≤${Math.round(SCORECARD_CAPABILITY_KEEP_RATIO * 100)}% of the prior on ≥${SCORECARD_CAPABILITY_MIN_TASKS}-task reports.`,
    body: `capability.latest.resolveRate is resolved/total of the newest persisted swe-bench report — buildCapabilitySection (src/core/fleet/scorecard.ts) reads it through loadLastReport (src/core/eval/swe-bench.ts), the latest ~/.ashlr/eval/<id>.json by report ts, so each endpoint's figure is simply whichever benchmark report was newest when that snapshot was written. Identical report ids at both endpoints read flat and cannot fire; a firing pair means a newer report landed between them and resolved a smaller share of its tasks. That is either the fleet's measured task-solving capability regressing or an explained move — an engine or dataset swap between the quoted reports reads identically, and eval infrastructure that resolves nothing reports an honest 0%. Check the quoted reports under ~/.ashlr/eval/ for engine, dataset and run provenance, corroborate against \`phm eval passk alerts --json\` lane scorecards, and check \`phm fleet scorecard --json\` selfEvaluation.capability for the live read.`,
    title: (window) => `Fleet scorecard ${window}: latest eval resolve rate down ≥10 points and ≥30% week over week`,
  },
  {
    key: 'cost-rise',
    section: 'cost',
    field: 'perMergedChangeUsd',
    sectionName: 'cost',
    fires: ({ priorValue, newestValue }) =>
      priorValue > 0 && newestValue >= priorValue * SCORECARD_COST_RISE_RATIO,
    evidenceLine: ({ priorValue, newestValue, prior, newest }, window) =>
      `- ${window} cost per merged change: ${usd(priorValue)} (${utcDay(prior.tsMs)}) → ${usd(newestValue)} (${utcDay(newest.tsMs)}) — up at least ${Math.round((SCORECARD_COST_RISE_RATIO - 1) * 100)}%.`,
    body: `cost per merged change is producer spend joined to authenticated realized merges (ScorecardCost in src/core/fleet/scorecard.ts). A ≥50% week-over-week rise means each merge is costing more — check whether total spend grew or the merge denominator shrank: cost.mergedChanges and merges.realized on the same snapshots separate the two. The job-cost and launch-cost ledgers and \`phm fleet router-weights\` show which lanes and engines drove spend.`,
    title: (window) => `Fleet scorecard ${window}: cost per merged change up at least 50% week over week`,
  },
  {
    key: 'token-spend-rise',
    section: 'cost',
    field: 'mergedChanges',
    sectionName: 'cost',
    fires: ({ prior, newest }) => {
      const priorMerges = costMergedChanges(prior.record);
      const newestMerges = costMergedChanges(newest.record);
      const priorPer = recordedTokensPerMerge(prior.record);
      const newestPer = recordedTokensPerMerge(newest.record);
      return priorMerges !== undefined && newestMerges !== undefined &&
        priorMerges >= SCORECARD_TOKEN_MIN_MERGES && newestMerges >= SCORECARD_TOKEN_MIN_MERGES &&
        priorPer !== undefined && newestPer !== undefined &&
        priorPer > 0 &&
        newestPer >= priorPer * SCORECARD_COST_RISE_RATIO;
    },
    evidenceLine: ({ prior, newest }, window) => {
      const priorPer = recordedTokensPerMerge(prior.record);
      const newestPer = recordedTokensPerMerge(newest.record);
      const priorIn = costTokensIn(prior.record);
      const priorOut = costTokensOut(prior.record);
      const newestIn = costTokensIn(newest.record);
      const newestOut = costTokensOut(newest.record);
      const priorTotal = priorIn !== undefined && priorOut !== undefined ? priorIn + priorOut : undefined;
      const newestTotal = newestIn !== undefined && newestOut !== undefined ? newestIn + newestOut : undefined;
      const total = (value: EndpointValue): string => (value === undefined ? 'unknown' : tokens(value));
      return `- ${window} recorded tokens per realized merge: ${tokens(priorPer ?? Number.NaN)} (${utcDay(prior.tsMs)}) → ${tokens(newestPer ?? Number.NaN)} (${utcDay(newest.tsMs)}) — window totals ${total(priorTotal)} in+out tokens over ${shown(costMergedChanges(prior.record))} realized merge(s) → ${total(newestTotal)} in+out tokens over ${shown(costMergedChanges(newest.record))} realized merge(s); up at least ${Math.round((SCORECARD_COST_RISE_RATIO - 1) * 100)}% against the ≥${SCORECARD_TOKEN_MIN_MERGES}-merge volume bar.`;
    },
    body: `cost.totalTokensIn/totalTokensOut are the summed tokensIn/tokensOut on 'proposed' decision rows of this window's realized-merge proposals (buildCostSection in src/core/fleet/scorecard.ts over the decisions ledger — the same rows whose costUsd feeds cost.perMergedChangeUsd). The compared figure is recorded tokens per realized merge: cost-rise watches the USD axis, but seats on subscription lanes or engines that report no USD still record token usage, so perMergedChangeUsd can sit flat or null while token intensity climbs — this is the pooled read of that axis (the byEngine split carries the same tokensIn/tokensOut sums per (engine, model) cell, which engine-token-spend-rise folds into per-lane items). A ≥50% week-over-week rise at ≥${SCORECARD_TOKEN_MIN_MERGES} realized merges on both endpoints means each merge is burning more recorded tokens — separate spend growth from merge-count shrink on the same snapshots (mergedChanges and merges.realized are both quoted), then check what drove it: larger contexts or diffs, model or tier drift on the seats, retry and recut spend, or producers whose 'proposed' rows started carrying token fields they previously lacked (a coverage change reads identically). \`phm fleet scorecard --json\` exposes cost live.`,
    title: (window) => `Fleet scorecard ${window}: recorded tokens per realized merge up at least 50% week over week`,
  },
  {
    key: 'proposals-stall',
    section: 'proposals',
    field: 'filed',
    sectionName: 'proposals',
    fires: ({ priorValue, newestValue }) =>
      priorValue >= SCORECARD_PROPOSALS_BASELINE && newestValue === 0,
    evidenceLine: ({ priorValue, newestValue, prior, newest }, window) =>
      `- ${window} proposals filed: ${priorValue} (${utcDay(prior.tsMs)}) → ${newestValue} (${utcDay(newest.tsMs)}) — stalled at zero against the ≥${SCORECARD_PROPOSALS_BASELINE} baseline bar.`,
    body: `filed proposals are proposals created or dispatched inside the window (ScorecardProposals over the inbox proposal store). Zero after a real baseline means the proposal pipeline stopped feeding the fleet — check the steward and improve loop, proposal intake and dispatch health (\`phm improve\`, the daemon tick ledgers, the proposals store under the fleet home).`,
    title: (window) => `Fleet scorecard ${window}: filed proposals fell to zero week over week`,
  },
  {
    key: 'lessons-stall',
    section: 'learning',
    field: 'rejectionLessonsWritten',
    sectionName: 'learning',
    fires: ({ priorValue, newestValue }) =>
      priorValue >= SCORECARD_LESSONS_BASELINE && newestValue === 0,
    evidenceLine: ({ priorValue, newestValue, prior, newest }, window) =>
      `- ${window} rejection lessons written: ${priorValue} (${utcDay(prior.tsMs)}) → ${newestValue} (${utcDay(newest.tsMs)}) — stalled at zero against the ≥${SCORECARD_LESSONS_BASELINE} baseline bar.`,
    body: `rejectionLessonsWritten counts 'self-improve:written' decision rows — the anti-playbook lesson writer's own telemetry (ScorecardLearning over the decisions ledger). Zero after a real baseline means rejected-work lessons stopped being written — check sweepRejectionLearning and the self-improve decision path on the daemon tick. A legitimately quiet window (no rejections to learn from) explains a zero too, which is why this stays a question, not a verdict.`,
    title: (window) => `Fleet scorecard ${window}: rejection lessons written fell to zero week over week`,
  },
  {
    key: 'judge-stall',
    section: 'judge',
    field: 'calls',
    sectionName: 'judge',
    fires: ({ newest, priorValue, newestValue }) => {
      const newestFiled = proposalFiled(newest.record);
      return priorValue >= SCORECARD_JUDGE_MIN_CALLS &&
        newestValue === 0 &&
        newestFiled !== undefined && newestFiled >= SCORECARD_PROPOSALS_BASELINE;
    },
    evidenceLine: ({ prior, newest, priorValue, newestValue }, window) =>
      `- ${window} judge calls: ${priorValue} 'judged' decision row(s) (${utcDay(prior.tsMs)}) → ${newestValue} (${utcDay(newest.tsMs)}) — zero judgments while ${shown(proposalFiled(newest.record))} proposal(s) filed at the newest endpoint, past the ≥${SCORECARD_PROPOSALS_BASELINE}-filed intake bar; the ≥${SCORECARD_JUDGE_MIN_CALLS}-call prior baseline makes the silence a stall rather than a quiet week.`,
    body: `judge.calls counts 'judged' action rows in the decisions ledger — ScorecardJudge over readDecisionsDetailed in src/core/fleet/scorecard.ts, the same ledger judge-failure-rise and verdict-latency-rise read. Both judge call sites write 'judged' only when a judge client actually ran: the manager's judge sweep records 'escalated' with reason 'manager-judge-unavailable' when resolveIndependentReviewer finds none (src/core/fleet/manager.ts), and the inbox merge gate's inline judge records 'escalated' 'manager judge unavailable — gate 7 fail closed' and leaves the proposal PENDING (src/core/inbox/merge.ts). Zero 'judged' rows while proposals keep filing means every merge attempt fails closed at the verdict step — auto-merge stays armed but nothing can earn a 'ship', so realized merges starve downstream of a pipeline that looks alive. judge-failure-rise cannot see it (failureRate is null at zero calls), verdict-latency-rise has no proposed→judged pairs to time, and proposals-stall stays quiet because intake never stopped. Check judge client resolution and reviewer independence — provider auth, quota and engine availability behind resolveIndependentReviewer and getActiveClient — \`phm fleet judge-health --json\` for the live kappa/failure read, and the decisions ledger's 'escalated' rows for the accumulating 'manager-judge-unavailable' and 'gate 7 fail closed' reasons. A legitimately quiet pipeline — every filed proposal still in verification, none yet merge-eligible — explains a zero too, which is why this stays a question, not a verdict.`,
    title: (window) => `Fleet scorecard ${window}: judge calls fell to zero while proposals kept filing week over week`,
  },
  {
    key: 'judge-failure-rise',
    section: 'judge',
    field: 'failureRate',
    sectionName: 'judge',
    fires: ({ prior, newest, priorValue, newestValue }) => {
      const priorCalls = judgeCalls(prior.record);
      const newestCalls = judgeCalls(newest.record);
      return priorCalls !== undefined && newestCalls !== undefined &&
        priorCalls >= SCORECARD_JUDGE_MIN_CALLS && newestCalls >= SCORECARD_JUDGE_MIN_CALLS &&
        newestValue >= SCORECARD_JUDGE_FAILURE_BAR &&
        newestValue - priorValue >= SCORECARD_JUDGE_FAILURE_JUMP;
    },
    evidenceLine: ({ prior, newest, priorValue, newestValue }, window) =>
      `- ${window} judge failure rate: ${pct(priorValue)} of ${shown(judgeCalls(prior.record))} judged call(s) (${utcDay(prior.tsMs)}) → ${pct(newestValue)} of ${shown(judgeCalls(newest.record))} judged call(s) (${utcDay(newest.tsMs)}) — a ≥${Math.round(SCORECARD_JUDGE_FAILURE_JUMP * 100)}-point jump to a ≥${Math.round(SCORECARD_JUDGE_FAILURE_BAR * 100)}% rate against the ≥${SCORECARD_JUDGE_MIN_CALLS}-call volume bar; ${shown(judgeFailures(prior.record))} → ${shown(judgeFailures(newest.record))} recorded parse/network failure(s).`,
    body: `judge failureRate is the share of 'judged' decision rows whose judgeReasonCode is judge-parse-failure or judge-network-failure over all judge calls (ScorecardJudge over the decisions ledger in src/core/fleet/scorecard.ts; the verdict client is resolveFrontierJudgeClient in src/core/fleet/manager.ts). A sustained jump means the fleet's verdict pipeline is degrading — parse failures say the judge's output broke its verdict contract, network failures say the endpoint is unreachable — and every credit, cost and merge attribution downstream of 'judged' rows inherits the gap. Check \`phm fleet judge-health --json\` for the live kappa/failure read, whether the engine or rubric drifted, and whether judge calls are being throttled or erroring before they record.`,
    title: (window) => `Fleet scorecard ${window}: judge failure rate jumped to ≥25% week over week`,
  },
  {
    key: 'judge-verdicts-starved',
    section: 'judge',
    field: 'verdicts',
    sectionName: 'judge',
    fires: ({ prior, newest, priorValue, newestValue }) => {
      const priorCalls = judgeCalls(prior.record);
      const newestCalls = judgeCalls(newest.record);
      return priorCalls !== undefined && newestCalls !== undefined &&
        priorCalls >= SCORECARD_JUDGE_MIN_CALLS &&
        newestCalls >= SCORECARD_JUDGE_MIN_CALLS &&
        priorValue >= SCORECARD_VERDICTS_BASELINE &&
        newestValue === 0;
    },
    evidenceLine: ({ prior, newest, priorValue, newestValue }, window) => {
      const priorCalls = judgeCalls(prior.record);
      const newestCalls = judgeCalls(newest.record);
      return `- ${window} judge real verdicts: ${priorValue} of ${shown(priorCalls)} 'judged' call(s) (${utcDay(prior.tsMs)}) → ${newestValue} of ${shown(newestCalls)} 'judged' call(s) (${utcDay(newest.tsMs)}) — every call at the newest endpoint was a judge-parse-failure or judge-network-failure fallback (${shown(judgeFailures(newest.record))} recorded failure(s)); both endpoints cleared the ≥${SCORECARD_JUDGE_MIN_CALLS}-call volume bar and the prior endpoint still landed verdicts.`;
    },
    body: `judge.verdicts is the count of 'judged' decision rows that produced a real judgment — calls minus the judge-parse-failure and judge-network-failure synthetic fallbacks (buildJudgeSection in src/core/fleet/scorecard.ts over the decisions ledger; the same rows judge-stall, judge-failure-rise and verdict-latency-rise read). The 'judged' writers are the manager's judge sweep (src/core/fleet/manager.ts), the inbox merge gate's Gate 7 (src/core/inbox/merge.ts), the auto-merge pass (src/core/fleet/automerge-pass.ts) and the racing recorder (src/core/fleet/model-racing.ts); judgeDecisionReasonCode in src/core/fleet/judge-decision-metadata.ts derives the failure codes from the finite detail sentinel. Zero verdicts on ≥${SCORECARD_JUDGE_MIN_CALLS} recorded calls means failureRate is exactly 100% — every merge attempt fails closed at the verdict step while the pipeline still looks busy — yet the sibling signals cannot see it: judge-stall needs calls at zero, judge-failure-rise needs a ≥${Math.round(SCORECARD_JUDGE_FAILURE_JUMP * 100)}-point weekly jump so a failure climb that stayed under the bar week over week — or one already near-total at baseline — reaches 100% silently, and decisions-backlog's recurring cells need failure records across ≥2 distinct days and ≥2 proposals a concentrated burst can miss. Parse failures say the judge's output broke its verdict contract; network failures say the endpoint is unreachable — check resolveIndependentReviewer and getActiveClient resolution, provider auth, quota and engine availability, and whether the judge model or rubric drifted. \`phm fleet judge-health --json\` for the live kappa/failure read, and the decisions ledger's 'judged' rows for the recorded failure-kind split.`,
    title: (window) => `Fleet scorecard ${window}: zero real judge verdicts on ≥10 calls week over week`,
  },
  {
    key: 'judge-failure-class-flip',
    section: 'judge',
    field: 'failures.parse',
    sectionName: 'judge',
    fires: ({ prior, newest, priorValue, newestValue }) => {
      const priorCalls = judgeCalls(prior.record);
      const newestCalls = judgeCalls(newest.record);
      const priorNetwork = judgeFailuresNetwork(prior.record);
      const newestNetwork = judgeFailuresNetwork(newest.record);
      if (priorCalls === undefined || newestCalls === undefined ||
        priorNetwork === undefined || newestNetwork === undefined ||
        priorCalls < SCORECARD_JUDGE_MIN_CALLS || newestCalls < SCORECARD_JUDGE_MIN_CALLS) return false;
      const priorTotal = priorValue + priorNetwork;
      const newestTotal = newestValue + newestNetwork;
      if (priorTotal < SCORECARD_JUDGE_MIN_FAILURES || newestTotal < SCORECARD_JUDGE_MIN_FAILURES) return false;
      const priorParseShare = priorValue / priorTotal;
      const newestParseShare = newestValue / newestTotal;
      const dominant = SCORECARD_FAILURE_CLASS_DOMINANT;
      return (priorParseShare >= dominant && newestParseShare <= 1 - dominant) ||
        (priorParseShare <= 1 - dominant && newestParseShare >= dominant);
    },
    evidenceLine: ({ prior, newest, priorValue, newestValue }, window) => {
      const priorNetwork = judgeFailuresNetwork(prior.record);
      const newestNetwork = judgeFailuresNetwork(newest.record);
      const priorCalls = judgeCalls(prior.record);
      const newestCalls = judgeCalls(newest.record);
      const mix = (parse: number, network: EndpointValue, calls: EndpointValue, ts: string): string => {
        const total = network === undefined ? 'unknown' : String(parse + network);
        return `${parse}/${shown(network)} parse/network failure(s) (${total} total) on ${shown(calls)} 'judged' call(s) — ${ts}`;
      };
      return `- ${window} judge failure mix: ${mix(priorValue, priorNetwork, priorCalls, utcDay(prior.tsMs))} → ${mix(newestValue, newestNetwork, newestCalls, utcDay(newest.tsMs))} — the ≥${Math.round(SCORECARD_FAILURE_CLASS_DOMINANT * 100)}%-dominant failure class flipped while both endpoints cleared the ≥${SCORECARD_JUDGE_MIN_CALLS}-call and ≥${SCORECARD_JUDGE_MIN_FAILURES}-failure bars.`;
    },
    body: `judge.failures splits every 'judged' decision row's failure into its recorded class — judge-parse-failure (the judge answered but its output broke the verdict contract) versus judge-network-failure (the endpoint never answered) — counted by buildJudgeSection in src/core/fleet/scorecard.ts from judgeReasonCode, the finite detail sentinel judgeDecisionReasonCode (src/core/fleet/judge-decision-metadata.ts) derives at each 'judged' writer: the manager's judge sweep (src/core/fleet/manager.ts), the inbox merge gate's Gate 7 (src/core/inbox/merge.ts), the auto-merge pass (src/core/fleet/automerge-pass.ts) and the racing recorder (src/core/fleet/model-racing.ts). The sibling judge signals cannot see a class flip: judge-failure-rise watches only the aggregate failureRate — a fleet parked at a steady failure rate emits nothing whether those failures are all transport or all contract — judge-verdicts-starved needs verdicts at exactly zero, judge-stall needs calls at zero, and decisions-backlog watches recurring failure kinds rather than the week-over-week mix. A flip says the breakage MOVED: parse-dominant means the judge's output contract drifted — a judge model, rubric or prompt change, response truncation, a schema edit — while network-dominant means the verdict endpoint is unreachable — auth, quota, connectivity or timeouts; the two remediations share nothing, so the aggregate rate sitting flat is exactly when naming the class matters most. Check resolveFrontierJudgeClient/resolveIndependentReviewer and getActiveClient resolution, provider auth and quota, whether the judge model or rubric changed between the quoted snapshots, and the decisions ledger's 'judged' rows for the recorded failure-kind split. \`phm fleet judge-health --json\` for the live kappa/failure read.`,
    title: (window) => `Fleet scorecard ${window}: judge failure mix flipped its dominant class week over week`,
  },
  {
    key: 'verdict-latency-rise',
    section: 'latency',
    field: 'dispatchToVerdictMsMedian',
    sectionName: 'latency',
    fires: ({ prior, newest, priorValue, newestValue }) => {
      const priorSamples = latencySamples(prior.record);
      const newestSamples = latencySamples(newest.record);
      return priorSamples !== undefined && newestSamples !== undefined &&
        priorSamples >= SCORECARD_LATENCY_MIN_SAMPLES && newestSamples >= SCORECARD_LATENCY_MIN_SAMPLES &&
        priorValue >= SCORECARD_LATENCY_BASELINE_MS &&
        newestValue >= priorValue * SCORECARD_LATENCY_RISE_RATIO &&
        newestValue >= SCORECARD_LATENCY_FLOOR_MS;
    },
    evidenceLine: ({ prior, newest, priorValue, newestValue }, window) =>
      `- ${window} dispatch-to-verdict median latency: ${duration(priorValue)} (${utcDay(prior.tsMs)}) → ${duration(newestValue)} (${utcDay(newest.tsMs)}) across ${shown(latencySamples(newest.record))} paired decision(s) — at least doubled past the ${duration(SCORECARD_LATENCY_FLOOR_MS)} floor against the ≥${SCORECARD_LATENCY_MIN_SAMPLES}-pair sample bar.`,
    body: `dispatchToVerdictMsMedian is the median proposed→judged delta over the decisions ledger (ScorecardLatency in src/core/fleet/scorecard.ts) — how long filed proposals wait for their verdict. A sustained doubling past the 4h floor means the decision loop slowed: check judge scheduling and throttle on the daemon tick, queue depth ahead of judging, engine availability and rate limits, and whether 'proposed' rows are journaled later than the work actually started (a timestamping artifact reads the same way). \`phm fleet scorecard\` shows the live window.`,
    title: (window) => `Fleet scorecard ${window}: dispatch-to-verdict median latency at least doubled week over week`,
  },
  {
    key: 'verdict-latency-tail',
    section: 'latency',
    field: 'dispatchToVerdictMsMean',
    sectionName: 'latency',
    fires: ({ prior, newest, priorValue, newestValue }) => {
      const priorSamples = latencySamples(prior.record);
      const newestSamples = latencySamples(newest.record);
      const newestMedian = latencyMedian(newest.record);
      return priorSamples !== undefined && newestSamples !== undefined &&
        priorSamples >= SCORECARD_LATENCY_MIN_SAMPLES && newestSamples >= SCORECARD_LATENCY_MIN_SAMPLES &&
        newestMedian !== undefined &&
        priorValue >= SCORECARD_TAIL_BASELINE_MS &&
        newestValue >= priorValue * SCORECARD_TAIL_RISE_RATIO &&
        newestValue >= SCORECARD_TAIL_FLOOR_MS &&
        newestValue >= newestMedian * SCORECARD_TAIL_MEDIAN_RATIO;
    },
    evidenceLine: ({ prior, newest, priorValue, newestValue }, window) => {
      const newestMedian = latencyMedian(newest.record);
      const newestSamples = latencySamples(newest.record);
      return `- ${window} dispatch-to-verdict MEAN latency: ${duration(priorValue)} (${utcDay(prior.tsMs)}) → ${duration(newestValue)} (${utcDay(newest.tsMs)}) across ${shown(newestSamples)} paired decision(s) — at least doubled past the ${duration(SCORECARD_TAIL_FLOOR_MS)} floor while the newest median held at ${newestMedian === undefined ? 'unknown' : duration(newestMedian)} (mean ≥${SCORECARD_TAIL_MEDIAN_RATIO}× median), against the ≥${SCORECARD_LATENCY_MIN_SAMPLES}-pair sample bar.`;
    },
    body: `dispatchToVerdictMsMean is the MEAN of the same proposed→judged deltas dispatchToVerdictMsMedian medians (ScorecardLatency over the decisions ledger in src/core/fleet/scorecard.ts) — verdict-latency-rise watches the typical wait, this signal watches the tail. A newest mean at least ${SCORECARD_TAIL_MEDIAN_RATIO}× the newest median means a subset of proposals waits orders of magnitude longer than typical while the median stays healthy: judge scheduling that starves a class of proposals (large diffs, specific engines or kinds), verdicts that only land after repeated judge failures and retries, 'proposed' rows journaled long before the work actually reached the judge, or a few ancient stuck proposals finally judging inside the window. Find the outlier pairs in the decisions ledger — the longest proposed→judged deltas name the stuck proposals — then check judge throttle and queue ordering on the daemon tick, per-engine judge availability, and whether 'proposed' timestamps precede real dispatch. \`phm fleet scorecard\` shows the live window.`,
    title: (window) => `Fleet scorecard ${window}: dispatch-to-verdict mean latency at least doubled with a ≥3× median tail week over week`,
  },
  {
    key: 'verdict-pairing-starved',
    section: 'latency',
    field: 'sampleSize',
    sectionName: 'latency',
    fires: ({ newest, priorValue, newestValue }) => {
      const newestCalls = judgeCalls(newest.record);
      const newestFiled = proposalFiled(newest.record);
      return priorValue >= SCORECARD_LATENCY_MIN_SAMPLES &&
        newestValue === 0 &&
        newestCalls !== undefined && newestCalls >= SCORECARD_JUDGE_MIN_CALLS &&
        newestFiled !== undefined && newestFiled >= SCORECARD_PROPOSALS_BASELINE;
    },
    evidenceLine: ({ prior, newest, priorValue, newestValue }, window) =>
      `- ${window} proposed→judged latency pairs: ${priorValue} recorded pair(s) (${utcDay(prior.tsMs)}) → ${newestValue} (${utcDay(newest.tsMs)}) — zero pairs while the newest endpoint still recorded ${shown(judgeCalls(newest.record))} 'judged' call(s) and ${shown(proposalFiled(newest.record))} filed proposal(s); the ≥${SCORECARD_LATENCY_MIN_SAMPLES}-pair prior baseline makes the collapse a starve rather than a quiet window.`,
    body: `latency.sampleSize is buildLatencySection's proposed→judged pair count (src/core/fleet/scorecard.ts over the decisions ledger): each 'judged' row joins the earliest 'proposed' row recorded for the same proposalId and counts only when the judged timestamp parses and is not earlier than the proposed one — dispatchToVerdictMsMedian/Mean are computed over exactly those pairs, so sampleSize is the latency section's evidence denominator. 'proposed' rows are journaled by the producer dispatch path at run completion (src/core/run/sandboxed-engine.ts) and 'judged' rows by the manager's judge sweep, the inbox merge gate's Gate 7, the auto-merge pass and the racing recorder — the same writers the judge signals name. Zero recorded pairs while 'judged' calls and filed proposals continue means the JOIN broke, not the pipeline: 'proposed' journaling stopped or moved (an action rename, a capture gate, a ledger split across homes), the proposalId linkage drifted between the two action rows, or judged timestamps now precede proposed ones — reversed deltas are discarded rather than counted, so clock skew across the fleet's nodes drops pairs silently. The sibling signals cannot see the collapse: judge-stall needs calls at zero, judge-failure-rise and judge-verdicts-starved need failure movement on live calls, and verdict-latency-rise/verdict-latency-tail require ≥${SCORECARD_LATENCY_MIN_SAMPLES} pairs at BOTH endpoints — they go permanently dark the moment pairing starves, which is exactly when this signal fires. The cost is silent telemetry loss: dispatchToVerdictMsMedian/Mean read null and every verdict-wait regression after the break is unmeasurable until the join heals. Check the decisions ledger for the window — whether 'proposed' rows exist at all, whether their proposalIds match the 'judged' rows', whether timestamps order — then the sandboxed-engine capture path's action string and clock sync across fleet nodes. A legitimately pair-free window — every judged proposal dispatched before the window opened while every filed proposal still awaits dispatch — explains a zero too, which is why this stays a question, not a verdict. \`phm fleet scorecard\` shows the live window.`,
    title: (window) => `Fleet scorecard ${window}: proposed→judged latency pairs fell to zero while judge calls and filings continued`,
  },
  {
    key: 'partial-capture-rise',
    section: 'proposals',
    field: 'partial',
    sectionName: 'proposals',
    fires: ({ prior, newest, priorValue, newestValue }) => {
      const priorFiled = proposalFiled(prior.record);
      const newestFiled = proposalFiled(newest.record);
      if (priorFiled === undefined || newestFiled === undefined ||
        priorFiled < SCORECARD_PARTIAL_MIN_FILED || newestFiled < SCORECARD_PARTIAL_MIN_FILED) return false;
      const priorShare = priorValue / priorFiled;
      const newestShare = newestValue / newestFiled;
      return newestValue >= SCORECARD_PARTIAL_MIN_COUNT &&
        newestShare >= SCORECARD_PARTIAL_SHARE_BAR &&
        newestShare - priorShare >= SCORECARD_PARTIAL_SHARE_JUMP;
    },
    evidenceLine: ({ prior, newest, priorValue, newestValue }, window) => {
      const priorFiled = proposalFiled(prior.record);
      const newestFiled = proposalFiled(newest.record);
      const priorShare = priorFiled === undefined || priorFiled === 0 ? Number.NaN : priorValue / priorFiled;
      const newestShare = newestFiled === undefined || newestFiled === 0 ? Number.NaN : newestValue / newestFiled;
      return `- ${window} proposals filed without a complete captured diff: ${shown(priorValue)}/${shown(priorFiled)} (${Number.isFinite(priorShare) ? pct(priorShare) : 'unknown'}) (${utcDay(prior.tsMs)}) → ${shown(newestValue)}/${shown(newestFiled)} (${Number.isFinite(newestShare) ? pct(newestShare) : 'unknown'}) (${utcDay(newest.tsMs)}) — share up ≥${Math.round(SCORECARD_PARTIAL_SHARE_JUMP * 100)} points to ≥${Math.round(SCORECARD_PARTIAL_SHARE_BAR * 100)}% against the ≥${SCORECARD_PARTIAL_MIN_FILED}-filed, ≥${SCORECARD_PARTIAL_MIN_COUNT}-partial bars.`;
    },
    body: `proposals.partial counts filed proposals without a complete captured diff — filed minus complete, where complete requires a non-empty diff and isPartial !== true (ScorecardProposals over the inbox proposal store in src/core/fleet/scorecard.ts). A rising share means an increasing fraction of filed work carries no usable diff — either diff capture is degrading (patch/PR capture, isPartial marking in the proposal writers) or producers are minting proposals that never had a diff to capture. Check the proposal store's recent rows for the partial cohort's producers and kinds, and whether a capture path changed. \`phm fleet scorecard\` shows the live window.`,
    title: (window) => `Fleet scorecard ${window}: partial-capture proposal share up ≥20 points week over week`,
  },
  {
    key: 'memory-footprint-rise',
    section: 'memory',
    field: 'rssGbHours',
    sectionName: 'memory',
    fires: ({ prior, newest, priorValue, newestValue }) => {
      const priorJobs = memoryJobs(prior.record);
      const newestJobs = memoryJobs(newest.record);
      return priorJobs !== undefined && newestJobs !== undefined &&
        priorJobs >= SCORECARD_MEMORY_MIN_JOBS && newestJobs >= SCORECARD_MEMORY_MIN_JOBS &&
        priorValue > 0 &&
        newestValue / newestJobs >= (priorValue / priorJobs) * SCORECARD_MEMORY_RISE_RATIO;
    },
    evidenceLine: ({ prior, newest, priorValue, newestValue }, window) => {
      const priorJobs = memoryJobs(prior.record);
      const newestJobs = memoryJobs(newest.record);
      const perPrior = priorJobs === undefined || priorJobs === 0 ? Number.NaN : priorValue / priorJobs;
      const perNewest = newestJobs === undefined || newestJobs === 0 ? Number.NaN : newestValue / newestJobs;
      return `- ${window} recorded job memory footprint: ${gbHours(perPrior)} GB·h/job across ${shown(priorJobs)} job(s), ${gbHours(priorValue)} GB·h total (${utcDay(prior.tsMs)}) → ${gbHours(perNewest)} GB·h/job across ${shown(newestJobs)} job(s), ${gbHours(newestValue)} GB·h total (${utcDay(newest.tsMs)}) — per-job RSS·time up ≥${Math.round((SCORECARD_MEMORY_RISE_RATIO - 1) * 100)}% against the ≥${SCORECARD_MEMORY_MIN_JOBS}-job volume bar.`;
    },
    body: `memory.rssGbHours is the time-weighted RSS integral across the window's MemoryJobRecords — every recorded job's process tree sampled about once a second and integrated (JobMemoryAccumulator in src/core/memory/job-accounting.ts; the account-job bridge appends records to ~/.ashlr/jobs.jsonl via appendMemoryJobRecord, and computeMemoryImpact in src/core/fleet/scorecard.ts folds them into the scorecard's optional memory section). memory.jobs counts the records, so the compared figure is per-job: a ≥50% week-over-week rise at comparable job volume means each recorded job held more memory·time — check for larger model contexts or bigger diffs, memory leaks in long-running seats, jobs simply running longer (GB·hours integrates time, so duration growth reads the same way), or a sampling-coverage change (a record whose observedMs cannot cover its span degrades the whole section rather than silently shifting the average). The same section's impact and impactPerGbHour show whether the footprint bought realized merges; \`phm fleet scorecard --json\` exposes selfEvaluation.memory live, and the section rides inside each persisted snapshot — the trend points the Growth charts plot do not carry it, so a sustained footprint move only ever showed up inside a JSON blob someone had to open.`,
    title: (window) => `Fleet scorecard ${window}: recorded job memory footprint up ≥50% per job week over week`,
  },
  {
    key: 'memory-efficiency-drop',
    section: 'memory',
    field: 'impactPerGbHour',
    sectionName: 'memory',
    fires: ({ prior, newest, priorValue, newestValue }) => {
      const priorJobs = memoryJobs(prior.record);
      const newestJobs = memoryJobs(newest.record);
      const priorImpact = memoryImpact(prior.record);
      const newestImpact = memoryImpact(newest.record);
      const priorRss = memoryRssGbHours(prior.record);
      const newestRss = memoryRssGbHours(newest.record);
      return priorJobs !== undefined && newestJobs !== undefined &&
        priorJobs >= SCORECARD_MEMORY_MIN_JOBS && newestJobs >= SCORECARD_MEMORY_MIN_JOBS &&
        priorImpact !== undefined && newestImpact !== undefined &&
        priorImpact >= SCORECARD_MEMORY_MIN_IMPACT &&
        priorRss !== undefined && priorRss > 0 &&
        newestRss !== undefined && newestRss > 0 &&
        priorValue > 0 &&
        newestValue * SCORECARD_MEMORY_RISE_RATIO <= priorValue;
    },
    evidenceLine: ({ prior, newest, priorValue, newestValue }, window) => {
      const priorJobs = memoryJobs(prior.record);
      const newestJobs = memoryJobs(newest.record);
      const priorImpact = memoryImpact(prior.record);
      const newestImpact = memoryImpact(newest.record);
      const priorRss = memoryRssGbHours(prior.record);
      const newestRss = memoryRssGbHours(newest.record);
      return `- ${window} recorded merges per GB·hour of job memory: ${perGbHour(priorValue)} → ${perGbHour(newestValue)} merges/GB·h (${utcDay(prior.tsMs)} → ${utcDay(newest.tsMs)}) — ${shown(priorImpact)} realized merge(s) among memory-accounted jobs over ${gbHours(priorRss ?? Number.NaN)} GB·h across ${shown(priorJobs)} job(s) → ${shown(newestImpact)} merge(s) over ${gbHours(newestRss ?? Number.NaN)} GB·h across ${shown(newestJobs)} job(s); at or below ${Math.round((1 / SCORECARD_MEMORY_RISE_RATIO) * 100)}% of the prior against the ≥${SCORECARD_MEMORY_MIN_JOBS}-job and ≥${SCORECARD_MEMORY_MIN_IMPACT}-merge volume bars.`;
    },
    body: `memory.impactPerGbHour is computeMemoryImpact's yield ratio (src/core/fleet/scorecard.ts): impact counts this window's authenticated realized merges whose jobId matches a MemoryJobRecord — the account-job bridge's per-job RSS·time records appended to ~/.ashlr/jobs.jsonl — divided by rssGbHours, the summed time-weighted RSS integral across those records; the writer nulls it when the denominator is not positive, so a defined figure always means recorded memory·time bought recorded merges. memory-footprint-rise watches the per-job denominator; this signal watches the yield — merges per GB·hour is the resource-efficiency axis the north star's cost-per-merge-down claim actually measures. A ≥33% week-over-week fall at ≥${SCORECARD_MEMORY_MIN_JOBS} recorded jobs and ≥${SCORECARD_MEMORY_MIN_IMPACT} prior-endpoint merges among them means each recorded GB·hour is converting into fewer merges — separate the causes on the quoted snapshots: rssGbHours up with impact flat is footprint or duration growth (memory-footprint-rise may co-fire — GB·hours integrates time, so longer jobs read the same way); impact down with rssGbHours flat means the memory-recorded cohort stopped landing merges — check whether merges moved onto jobs the account-job bridge does not record (telemetry coverage decoupling — the section stays healthy while describing an unrepresentative cohort) or the cohort's dispatched work stopped shipping (engine-merge-stall names the lanes); both moving means spend grew while yield fell. \`phm fleet scorecard --json\` exposes selfEvaluation.memory live.`,
    title: (window) => `Fleet scorecard ${window}: merges per GB·hour of recorded job memory down ≥33% week over week`,
  },
  {
    key: 'skill-cards-stall',
    section: 'learning',
    field: 'skillCardsWritten',
    sectionName: 'learning',
    fires: ({ priorValue, newestValue }) =>
      priorValue >= SCORECARD_SKILL_CARDS_BASELINE && newestValue === 0,
    evidenceLine: ({ priorValue, newestValue, prior, newest }, window) =>
      `- ${window} verified skill cards written: ${priorValue} 'skill-library:written' decision row(s) (${utcDay(prior.tsMs)}) → ${newestValue} (${utcDay(newest.tsMs)}) — zero minted cards against the ≥${SCORECARD_SKILL_CARDS_BASELINE}-card prior baseline.`,
    body: `skillCardsWritten counts 'skill-library:written' decision rows — ScorecardLearning over the decisions ledger in src/core/fleet/scorecard.ts, one row per applied proposal learnFromApplied (src/core/fleet/skill-library.ts) distilled into a signed SkillCard. Minting sits at the end of the post-merge credit-release chain — authenticated merge witness, the 14-day observation window, a clean adverse ledger, a manifested stability witness, then attestPostMergeCreditSkillCard signing (evaluatePostMergeCreditRelease and attestPostMergeCreditSkillCard in src/core/fleet/post-merge-credit.ts) — with learnFromApplied invoked from the automerge pass's applied-receipt sweep (src/core/fleet/automerge-pass.ts) and gated on foundry.skillLibrary !== false. Zero after a baseline that minted cards means the learned-skills production line went quiet while its consumers stayed live: verified cards are what selectVerifiedSkills/isEligibleCard surface to routing and dispatch and what skill-use events and trajectory outcome tallies join against, so retrieval keeps serving the old corpus while nothing new distills from merged outcomes. Sibling signals cannot see it: lessons-stall watches the rejection side ('self-improve:written' rows), credit-release-backlog watches the release sweep's recorded per-pass skips (a minting path that never runs records no skip), and skill-evidence-backlog watches corpus and use-ledger degradation plus the deliberate eligibility hold — none counts minted volume. Check whether qualifying merges happened at all (merges.realized on the same snapshots), the automerge pass's applied sweep, verifiedSkillInput's persisted-state read, the credit-release eligibility reasons on recent proposals, and the decisions ledger's 'skill-library:written' rows. Deliberate holds explain a zero — foundry.skillLibrary=false or the POST_MERGE_CREDIT_OPERATIONAL_RELEASE ops gate stops minting by design — but a hold already in place at the prior endpoint leaves that endpoint near zero too, so a firing pair means minting demonstrably worked a week earlier and then stopped; report no-change if the ledgers show an intended hold engaged between the endpoints.`,
    title: (window) => `Fleet scorecard ${window}: verified skill cards written fell to zero week over week`,
  },
];

const NO_CHANGE = 'If the recorded movement is explained — an intentional operator throttle, a declared maintenance hold, a reclassification the ledgers show, or the window simply had nothing to measure — report no-change and name the evidence.';

function scorecardTrendPrompt(
  spec: SignalSpec,
  window: ScorecardWindow,
  points: readonly SeriesPoint[],
  evaln: SignalEvaluation,
  degraded: readonly string[],
): string {
  const spanDays = Math.max(1, Math.round((evaln.newest.tsMs - points[0]!.tsMs) / DAY_MS));
  return [
    `Phantom's fleet scorecard history journal shows a sustained regression on the ${window} trailing window — the fleet's own north-star telemetry this backlog exists to act on.`,
    '',
    'Recorded snapshot evidence (append-only journal values, never estimates):',
    spec.evidenceLine(evaln, window),
    `- Series: ${points.length} snapshot(s) spanning ~${spanDays} day(s) ending ${utcDay(evaln.newest.tsMs)}; the baseline is the newest snapshot at least 7 days older (${utcDay(evaln.prior.tsMs)}); both endpoints' ${spec.sectionName} source read was healthy and complete at snapshot time.`,
    ...degraded,
    '',
    spec.body,
    '',
    `The journal is ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl — appendScorecardSnapshot writes it and readScorecardHistory reads it (src/core/fleet/scorecard-history.ts); computeFleetScorecard builds each snapshot (src/core/fleet/scorecard.ts). Its only other readers are the Growth charts and the fleet-history API — trend surfaces, never a fold into work. ${NO_CHANGE}`,
  ].join('\n');
}

function scorecardTrendItem(
  spec: SignalSpec,
  window: ScorecardWindow,
  points: readonly SeriesPoint[],
  evaln: SignalEvaluation,
  degraded: readonly string[],
  repo: string,
): CloudBacklogItem {
  return {
    id: `fleet-scorecard-${window}-${spec.key}`,
    title: spec.title(window).slice(0, MAX_TITLE_CHARS),
    prompt: scorecardTrendPrompt(spec, window, points, evaln, degraded),
    area: 'fleet-scorecard',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

const COST_JOIN_CAPPED_BODY = `cost.capped is buildCostSection's own flag (src/core/fleet/scorecard.ts): it walks the window's realized-merge proposal ids and reads each proposal's full decision history (readDecisions requireComplete) to sum producer costUsd and tokensIn/tokensOut, bounded at MAX_COST_JOIN_PROPOSALS = 500 lookups per snapshot. Past the bound it records capped:true — mergedChanges becomes the inspected subset and sourceQuality degrades ('cost-join-capped', or 'cost-join-degraded' when a per-proposal read also failed) — so cost.perMergedChangeUsd, cost.totalCostUsd and cost.totalTokensIn/Out read partial figures, every consumer of those numbers (the Growth charts and fleet-history API included) inherits the gap, and every cost trend signal in this fold goes quiet on the degraded gate at the same time. A capped flag alongside realized merges far past 500 means the join bound is undersized for the fleet's volume — raise MAX_COST_JOIN_PROPOSALS (each lookup is a per-proposal ledger read, so the bound exists to keep snapshot builds cheap) or shard/sample the join deterministically; a flag near the bound points at realizedIds growth — more merges, or id-set inflation — rather than a bound that simply aged out. \`phm fleet scorecard --json\` exposes cost.capped live.`;

function costJoinCappedPrompt(
  window: ScorecardWindow,
  points: readonly SeriesPoint[],
  prior: SeriesPoint,
  newest: SeriesPoint,
  degraded: readonly string[],
): string {
  const spanDays = Math.max(1, Math.round((newest.tsMs - points[0]!.tsMs) / DAY_MS));
  const priorFlag = costJoinCapped(prior.record);
  const newestReasons = costDegradedReasons(newest.record);
  const realized = endpointValue(newest.record, 'merges', 'realized');
  return [
    `Phantom's fleet scorecard history journal shows the ${window} window's cost join hit its per-proposal read bound — the fleet's own north-star telemetry this backlog exists to act on.`,
    '',
    'Recorded snapshot evidence (append-only journal values, never estimates):',
    `- ${window} cost.capped: ${priorFlag === undefined ? 'unknown' : String(priorFlag)} (${utcDay(prior.tsMs)}) → true (${utcDay(newest.tsMs)}) — the newest snapshot's cost section records the MAX_COST_JOIN_PROPOSALS bound was hit${newestReasons !== '' ? ` (sourceQuality reasons: ${newestReasons})` : ''}; realized merges at that endpoint: ${shown(realized)}.`,
    `- Series: ${points.length} snapshot(s) spanning ~${spanDays} day(s) ending ${utcDay(newest.tsMs)}; the baseline is the newest snapshot at least 7 days older (${utcDay(prior.tsMs)}). The flag is the writer's own recorded state — the cost section's sourceQuality is degraded precisely because it capped, so the healthy+complete gate that guards every numeric cost read cannot apply here.`,
    ...degraded,
    '',
    COST_JOIN_CAPPED_BODY,
    '',
    `The journal is ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl — appendScorecardSnapshot writes it and readScorecardHistory reads it (src/core/fleet/scorecard-history.ts); computeFleetScorecard builds each snapshot (src/core/fleet/scorecard.ts). Its only other readers are the Growth charts and the fleet-history API — trend surfaces, never a fold into work. ${NO_CHANGE}`,
  ].join('\n');
}

function costJoinCappedItem(
  window: ScorecardWindow,
  points: readonly SeriesPoint[],
  prior: SeriesPoint,
  newest: SeriesPoint,
  degraded: readonly string[],
  repo: string,
): CloudBacklogItem {
  return {
    id: `fleet-scorecard-${window}-cost-join-capped`,
    title: `Fleet scorecard ${window}: cost join capped — realized merges exceeded the per-snapshot read bound`.slice(0, MAX_TITLE_CHARS),
    prompt: costJoinCappedPrompt(window, points, prior, newest, degraded),
    area: 'fleet-scorecard',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

const CAPABILITY_UNAVAILABLE_BODY = `capability.state is buildCapabilitySection's own availability flag (src/core/fleet/scorecard.ts): 'observed' means loadLastReport (src/core/eval/swe-bench.ts) read the newest persisted bench report under ~/.ashlr/eval/, while 'unavailable' records the two ways that read fails — sourceQuality.sourceState 'missing' when no swe-bench report has ever been persisted or the store lost them, and 'degraded' with reason 'eval-report-read-error' when the eval directory read itself threw. The numeric signals cannot see the transition: endpointValue's healthy+complete gate returns undefined for both unavailable shapes, so capability-resolve-drop goes permanently dark while the section stays down and no sibling signal watches section availability — the same blind spot cost-join-capped covers for cost.capped. The claim is the recorded reports disappeared or became unreadable after being observed, not that evals stopped running — the swe-bench eval is operator-invoked (\`ashlr eval swe-bench\`), so report cadence is expected to be irregular; check the ~/.ashlr/eval/ store itself — deleted or corrupted reports, a permissions or disk error on the directory, an ASHLR_HOME move — and whether a fresh \`ashlr eval swe-bench\` run persists a new report. \`phm fleet scorecard --json\` exposes selfEvaluation.capability live.`;

function capabilityUnavailablePrompt(
  window: ScorecardWindow,
  points: readonly SeriesPoint[],
  prior: SeriesPoint,
  newest: SeriesPoint,
  priorCap: CapabilityAvailability,
  newestCap: CapabilityAvailability,
  degraded: readonly string[],
): string {
  const spanDays = Math.max(1, Math.round((newest.tsMs - points[0]!.tsMs) / DAY_MS));
  return [
    `Phantom's fleet scorecard history journal shows the ${window} window's capability section lost its eval evidence — the fleet's own north-star telemetry this backlog exists to act on.`,
    '',
    'Recorded snapshot evidence (append-only journal values, never estimates):',
    `- ${window} capability.state: 'observed' (${utcDay(prior.tsMs)}; last persisted report — ${capabilityReportLabel(prior.record)}) → 'unavailable' (${utcDay(newest.tsMs)}; sourceQuality.sourceState '${newestCap.sourceState}', reason: ${newestCap.reason}) — the newest snapshot could not read any persisted swe-bench report where the baseline endpoint could (prior endpoint state '${priorCap.state}').`,
    `- Series: ${points.length} snapshot(s) spanning ~${spanDays} day(s) ending ${utcDay(newest.tsMs)}; the baseline is the newest snapshot at least 7 days older (${utcDay(prior.tsMs)}). The state flag is the writer's own recorded availability — the unavailable section's degraded or missing sourceQuality is the evidence, so the healthy+complete gate that guards every numeric capability read cannot apply here.`,
    ...degraded,
    '',
    CAPABILITY_UNAVAILABLE_BODY,
    '',
    `The journal is ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl — appendScorecardSnapshot writes it and readScorecardHistory reads it (src/core/fleet/scorecard-history.ts); computeFleetScorecard builds each snapshot (src/core/fleet/scorecard.ts). Its only other readers are the Growth charts and the fleet-history API — trend surfaces, never a fold into work. ${NO_CHANGE}`,
  ].join('\n');
}

function capabilityUnavailableItem(
  window: ScorecardWindow,
  points: readonly SeriesPoint[],
  prior: SeriesPoint,
  newest: SeriesPoint,
  priorCap: CapabilityAvailability,
  newestCap: CapabilityAvailability,
  degraded: readonly string[],
  repo: string,
): CloudBacklogItem {
  return {
    id: `fleet-scorecard-${window}-capability-unavailable`,
    title: `Fleet scorecard ${window}: capability section went dark — newest snapshot records 'unavailable'`.slice(0, MAX_TITLE_CHARS),
    prompt: capabilityUnavailablePrompt(window, points, prior, newest, priorCap, newestCap, degraded),
    area: 'fleet-scorecard',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

// ---------------------------------------------------------------------------
// byEngine per-cell regressions
// ---------------------------------------------------------------------------

/** One validated byEngine split row — the fields the engine signals read. */
interface EngineSplitEntry {
  engine: string;
  model: string;
  dispatches: number;
  realizedMerges: number;
  costUsd: number;
  costPerRealizedMergeUsd: number | null;
  /**
   * Recorded token sums on the cell's 'proposed' rows — undefined when the
   * snapshot predates the fields or carries a malformed value, so the
   * token signal stays quiet while merge-stall and cost-rise still read
   * the row. Both must be defined for a per-merge token figure.
   */
  tokensIn?: number;
  tokensOut?: number;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * The snapshot's byEngine split as validated entries, or undefined when
 * the section cannot speak. computeFleetScorecard writes byEngine only
 * when the decisions+proposal+identity attribution join succeeded
 * (buildEngineSplits returns [] otherwise), so a non-empty well-formed
 * split is itself the health proof — rows failing the writer's own
 * contract are skipped like the reader's malformed-line handling, and
 * an empty or absent split yields nothing rather than a fabricated
 * zero-activity read.
 */
function engineSplitEntries(record: ScorecardSnapshotRecord): EngineSplitEntry[] | undefined {
  const scorecard: unknown = record.scorecard;
  if (!isRecord(scorecard)) return undefined;
  const byEngine: unknown = scorecard['byEngine'];
  if (!Array.isArray(byEngine)) return undefined;
  const entries: EngineSplitEntry[] = [];
  for (const raw of byEngine) {
    if (!isRecord(raw)) continue;
    const engine = raw['engine'];
    const model = raw['model'];
    if (typeof engine !== 'string' || engine.trim() === '' || engine.length > 128) continue;
    if (typeof model !== 'string' || model.trim() === '' || model.length > 256) continue;
    const dispatches = nonNegativeNumber(raw['dispatches']);
    const realizedMerges = nonNegativeNumber(raw['realizedMerges']);
    const costUsd = nonNegativeNumber(raw['costUsd']);
    const rawCostPer = raw['costPerRealizedMergeUsd'];
    let costPerRealizedMergeUsd: number | null;
    if (rawCostPer === null) {
      costPerRealizedMergeUsd = null;
    } else {
      const costPer = nonNegativeNumber(rawCostPer);
      if (costPer === undefined) continue;
      costPerRealizedMergeUsd = costPer;
    }
    if (dispatches === undefined || realizedMerges === undefined || costUsd === undefined) continue;
    entries.push({
      engine, model, dispatches, realizedMerges, costUsd, costPerRealizedMergeUsd,
      tokensIn: nonNegativeNumber(raw['tokensIn']),
      tokensOut: nonNegativeNumber(raw['tokensOut']),
    });
  }
  return entries.length > 0 ? entries : undefined;
}

/** One regressing (engine, model) cell across the two endpoints. */
interface EngineSplitCell {
  engine: string;
  model: string;
  prior: EngineSplitEntry;
  newest: EngineSplitEntry;
}

interface EngineSignalSpec {
  /** Item-id signal key: `fleet-scorecard-<window>-<key>-<hash>`; keys carry the `engine-` prefix. */
  key: string;
  /** Regressing cells, deterministic order — strongest continued spend first. */
  cells(prior: readonly EngineSplitEntry[], newest: readonly EngineSplitEntry[]): EngineSplitCell[];
  evidenceLine(cell: EngineSplitCell, prior: SeriesPoint, newest: SeriesPoint, window: ScorecardWindow): string;
  title(window: ScorecardWindow, cell: EngineSplitCell): string;
  body: string;
}

function engineKey(entry: Pick<EngineSplitEntry, 'engine' | 'model'>): string {
  return JSON.stringify([entry.engine, entry.model]);
}

function indexByEngine(entries: readonly EngineSplitEntry[]): Map<string, EngineSplitEntry> {
  const map = new Map<string, EngineSplitEntry>();
  for (const entry of entries) map.set(engineKey(entry), entry);
  return map;
}

function sortCells(cells: EngineSplitCell[], rank: (cell: EngineSplitCell) => number): EngineSplitCell[] {
  return cells.sort((a, b) =>
    rank(b) - rank(a) ||
    b.newest.dispatches - a.newest.dispatches ||
    a.engine.localeCompare(b.engine) ||
    a.model.localeCompare(b.model));
}

/**
 * Recorded tokens per realized merge for one byEngine cell — the cell's
 * summed tokensIn+tokensOut on its 'proposed' decision rows divided by
 * its realized merges, the per-engine counterpart of the fleet-level
 * token-spend-rise figure. Undefined when either token field is absent
 * (a snapshot predating the fields) or the merge denominator is zero —
 * never a fabricated division.
 */
function engineTokensPerMerge(entry: EngineSplitEntry): number | undefined {
  if (entry.tokensIn === undefined || entry.tokensOut === undefined || entry.realizedMerges <= 0) {
    return undefined;
  }
  return (entry.tokensIn + entry.tokensOut) / entry.realizedMerges;
}

const ENGINE_SIGNALS: readonly EngineSignalSpec[] = [
  {
    key: 'engine-merge-stall',
    cells(prior, newest) {
      const newestByKey = indexByEngine(newest);
      const cells: EngineSplitCell[] = [];
      const seen = new Set<string>();
      for (const p of prior) {
        const key = engineKey(p);
        if (seen.has(key) || p.realizedMerges < ENGINE_MERGE_PRIOR_MIN) continue;
        const n = newestByKey.get(key);
        if (n === undefined || n.realizedMerges !== 0 || n.dispatches < ENGINE_DISPATCH_MIN) continue;
        seen.add(key);
        cells.push({ engine: p.engine, model: p.model, prior: p, newest: n });
      }
      return sortCells(cells, (cell) => cell.newest.dispatches);
    },
    evidenceLine: ({ prior: p, newest: n }, priorPoint, newestPoint, window) =>
      `- ${window} byEngine '${p.engine}:${p.model}': realized merges ${p.realizedMerges} → ${n.realizedMerges} (${utcDay(priorPoint.tsMs)} → ${utcDay(newestPoint.tsMs)}) while dispatches continued ${p.dispatches} → ${n.dispatches}; engine spend ${usd(p.costUsd)} → ${usd(n.costUsd)}.`,
    title: (window, cell) =>
      `Fleet scorecard ${window}: '${cell.engine}:${cell.model}' dispatched ${cell.newest.dispatches}× but recorded 0 realized merges week over week`,
    body: `byEngine splits the window's decisions-ledger attribution per producer engine+model (ScorecardEngineSplit via buildEngineSplits in src/core/fleet/scorecard.ts): dispatches count 'proposed' rows, realizedMerges counts the authenticated realized-merge selection attributed through each proposal's producer identity, and costUsd sums the recorded producer spend on those rows. A cell that shipped ≥${ENGINE_MERGE_PRIOR_MIN} realized merges at the baseline endpoint, kept dispatching ≥${ENGINE_DISPATCH_MIN} proposals, and recorded zero realized merges at the newest endpoint means the fleet is still paying that lane for work that stopped landing — check the lane's seat capacity and health, model catalog drift, grant stage and engine availability, rate limits, and whether its dispatches are failing, being held or being routed to recuts. The fleet-level merges.realized signal only sees the total; this cell names which engine carried the stall. \`phm fleet scorecard --json\` exposes byEngine live.`,
  },
  {
    key: 'engine-cost-rise',
    cells(prior, newest) {
      const newestByKey = indexByEngine(newest);
      const cells: EngineSplitCell[] = [];
      const seen = new Set<string>();
      for (const p of prior) {
        const key = engineKey(p);
        if (seen.has(key)) continue;
        const n = newestByKey.get(key);
        if (n === undefined || p.realizedMerges < ENGINE_COST_MIN_MERGES ||
          n.realizedMerges < ENGINE_COST_MIN_MERGES ||
          p.costPerRealizedMergeUsd === null || p.costPerRealizedMergeUsd <= 0 ||
          n.costPerRealizedMergeUsd === null) continue;
        if (n.costPerRealizedMergeUsd < p.costPerRealizedMergeUsd * SCORECARD_COST_RISE_RATIO) continue;
        seen.add(key);
        cells.push({ engine: p.engine, model: p.model, prior: p, newest: n });
      }
      return sortCells(cells, (cell) =>
        (cell.newest.costPerRealizedMergeUsd ?? 0) / (cell.prior.costPerRealizedMergeUsd ?? 1));
    },
    evidenceLine: ({ prior: p, newest: n }, priorPoint, newestPoint, window) =>
      `- ${window} byEngine '${p.engine}:${p.model}': cost per realized merge ${usd(p.costPerRealizedMergeUsd ?? 0)} → ${usd(n.costPerRealizedMergeUsd ?? 0)} (${utcDay(priorPoint.tsMs)} → ${utcDay(newestPoint.tsMs)}) across ${p.realizedMerges} → ${n.realizedMerges} realized merges; engine spend ${usd(p.costUsd)} → ${usd(n.costUsd)} on ${p.dispatches} → ${n.dispatches} dispatches.`,
    title: (window, cell) =>
      `Fleet scorecard ${window}: '${cell.engine}:${cell.model}' cost per realized merge up ≥50% week over week`,
    body: `byEngine.costPerRealizedMergeUsd is the cell's recorded producer spend divided by its realized merges (ScorecardEngineSplit via buildEngineSplits in src/core/fleet/scorecard.ts) — the per-engine counterpart of the fleet-level cost.perMergedChangeUsd signal. A ≥50% week-over-week rise at ≥${ENGINE_COST_MIN_MERGES} realized merges on both endpoints means this lane's merges got more expensive — separate spend growth from merge-count shrink on the same cells (costUsd and realizedMerges are both quoted), then check what drove it: larger contexts or diffs, retry and recut spend, model or tier drift on the seat, or a slower merge path inflating per-merge cost. The fleet-level cost-rise signal only sees the pooled figure; this cell names which engine carried the rise. \`phm fleet scorecard --json\` exposes byEngine live.`,
  },
  {
    key: 'engine-token-spend-rise',
    cells(prior, newest) {
      const newestByKey = indexByEngine(newest);
      const cells: EngineSplitCell[] = [];
      const seen = new Set<string>();
      for (const p of prior) {
        const key = engineKey(p);
        if (seen.has(key)) continue;
        const n = newestByKey.get(key);
        if (n === undefined || p.realizedMerges < ENGINE_TOKEN_MIN_MERGES ||
          n.realizedMerges < ENGINE_TOKEN_MIN_MERGES) continue;
        const priorPer = engineTokensPerMerge(p);
        const newestPer = engineTokensPerMerge(n);
        if (priorPer === undefined || newestPer === undefined ||
          priorPer <= 0 || newestPer < priorPer * SCORECARD_COST_RISE_RATIO) continue;
        seen.add(key);
        cells.push({ engine: p.engine, model: p.model, prior: p, newest: n });
      }
      return sortCells(cells, (cell) =>
        (engineTokensPerMerge(cell.newest) ?? 0) / (engineTokensPerMerge(cell.prior) ?? 1));
    },
    evidenceLine: ({ prior: p, newest: n }, priorPoint, newestPoint, window) => {
      const priorPer = engineTokensPerMerge(p);
      const newestPer = engineTokensPerMerge(n);
      const priorTotal = p.tokensIn !== undefined && p.tokensOut !== undefined
        ? p.tokensIn + p.tokensOut : undefined;
      const newestTotal = n.tokensIn !== undefined && n.tokensOut !== undefined
        ? n.tokensIn + n.tokensOut : undefined;
      const total = (value: number | undefined): string => (value === undefined ? 'unknown' : tokens(value));
      return `- ${window} byEngine '${p.engine}:${p.model}': recorded tokens per realized merge ${tokens(priorPer ?? Number.NaN)} → ${tokens(newestPer ?? Number.NaN)} (${utcDay(priorPoint.tsMs)} → ${utcDay(newestPoint.tsMs)}) — cell totals ${total(priorTotal)} in+out tokens over ${p.realizedMerges} realized merges on ${p.dispatches} dispatches → ${total(newestTotal)} in+out tokens over ${n.realizedMerges} realized merges on ${n.dispatches} dispatches; up at least ${Math.round((SCORECARD_COST_RISE_RATIO - 1) * 100)}% against the ≥${ENGINE_TOKEN_MIN_MERGES}-merge volume bar.`;
    },
    title: (window, cell) =>
      `Fleet scorecard ${window}: '${cell.engine}:${cell.model}' recorded tokens per realized merge up ≥50% week over week`,
    body: `byEngine.tokensIn/tokensOut are the summed tokensIn/tokensOut on the cell's 'proposed' decision rows (ScorecardEngineSplit via buildEngineSplits in src/core/fleet/scorecard.ts) — the per-engine counterpart of the fleet-level token-spend-rise signal, and the only read that separates a subscription or no-USD lane's token intensity from its merge output: engine-cost-rise divides recorded costUsd, which seats reporting no USD never accumulate, so a lane can burn ever more tokens per merge while its cost-per-merge reads flat at zero. A ≥50% week-over-week rise at ≥${ENGINE_TOKEN_MIN_MERGES} realized merges on both endpoints means this engine's merges got more token-expensive — separate token-growth from merge-count shrink on the same cells (the totals, realized merges and dispatches are all quoted), then check what drove it: larger contexts or diffs, model or tier drift on the seat, retry and recut spend, or producers whose 'proposed' rows started carrying token fields they previously lacked (a coverage change reads identically — a cell whose snapshots predate the fields simply never fires). The fleet-level token-spend-rise signal only sees the pooled figure; this cell names which engine carried the rise. \`phm fleet scorecard --json\` exposes byEngine live.`,
  },
];

function engineScorecardPrompt(
  spec: EngineSignalSpec,
  window: ScorecardWindow,
  points: readonly SeriesPoint[],
  cell: EngineSplitCell,
  prior: SeriesPoint,
  newest: SeriesPoint,
  degraded: readonly string[],
): string {
  const spanDays = Math.max(1, Math.round((newest.tsMs - points[0]!.tsMs) / DAY_MS));
  return [
    `Phantom's fleet scorecard history journal shows a sustained regression on the ${window} trailing window — the fleet's own north-star telemetry this backlog exists to act on.`,
    '',
    'Recorded snapshot evidence (append-only journal values, never estimates):',
    spec.evidenceLine(cell, prior, newest, window),
    `- Series: ${points.length} snapshot(s) spanning ~${spanDays} day(s) ending ${utcDay(newest.tsMs)}; the baseline is the newest snapshot at least 7 days older (${utcDay(prior.tsMs)}); both endpoints' byEngine split was populated — computeFleetScorecard writes it only when the decisions+proposal+identity attribution join succeeded, so a non-empty split is the health proof.`,
    ...degraded,
    '',
    spec.body,
    '',
    `The journal is ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl — appendScorecardSnapshot writes it and readScorecardHistory reads it (src/core/fleet/scorecard-history.ts); computeFleetScorecard builds each snapshot (src/core/fleet/scorecard.ts). Its only other readers are the Growth charts and the fleet-history API — trend surfaces, never a fold into work. ${NO_CHANGE}`,
  ].join('\n');
}

function engineScorecardItem(
  spec: EngineSignalSpec,
  window: ScorecardWindow,
  points: readonly SeriesPoint[],
  cell: EngineSplitCell,
  prior: SeriesPoint,
  newest: SeriesPoint,
  degraded: readonly string[],
  repo: string,
): CloudBacklogItem {
  const cellHash = createHash('sha256')
    .update(JSON.stringify([spec.key, cell.engine, cell.model]))
    .digest('hex')
    .slice(0, 16);
  return {
    id: `fleet-scorecard-${window}-${spec.key}-${cellHash}`,
    title: spec.title(window, cell).slice(0, MAX_TITLE_CHARS),
    prompt: engineScorecardPrompt(spec, window, points, cell, prior, newest, degraded),
    area: 'fleet-scorecard',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * The comparable endpoint pair for one window series, or undefined when
 * the series cannot speak: too few snapshots, a frozen or future-dated
 * newest point (the writer appends at most daily from its daemon and
 * Verse callers, so
 * silence is ambiguous, never proof), or no snapshot at least
 * SCORECARD_COMPARE_LAG_MS older than the newest.
 */
function endpointPair(
  points: readonly SeriesPoint[] | undefined,
  nowMs: number,
): { prior: SeriesPoint; newest: SeriesPoint } | undefined {
  if (points === undefined || points.length < SCORECARD_MIN_SERIES_POINTS) return undefined;
  const newest = points[points.length - 1]!;
  if (nowMs - newest.tsMs > SCORECARD_FRESH_MS ||
    newest.tsMs - nowMs > SCORECARD_FUTURE_TOLERANCE_MS) return undefined;
  for (let i = points.length - 2; i >= 0; i--) {
    if (newest.tsMs - points[i]!.tsMs >= SCORECARD_COMPARE_LAG_MS) {
      return { prior: points[i]!, newest };
    }
  }
  return undefined;
}

/**
 * Backlog items for sustained week-over-week regressions in the fleet
 * scorecard history journal. Total: any read or fold failure yields no
 * items rather than throwing into discovery.
 */
export async function scorecardTrendBacklogItems(opts: ScorecardTrendItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const repoKey = repo.toLowerCase();
    if (repoKey !== FLEET_REPO && repoKey !== 'phantom') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const history = opts.history ?? readScorecardHistory({ limit: SCORECARD_HISTORY_LIMIT });
    if (!isRecord(history) || !Array.isArray(history.records)) return [];
    const degraded = degradedNote(history);
    const seriesByWindow = scorecardSeries(history.records);
    const limit = Math.max(1, Math.min(opts.limit ?? SCORECARD_TREND_MAX_ITEMS, SCORECARD_TREND_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    // Signal-major order: the north-star regression outranks the
    // operational stalls regardless of which window recorded it.
    for (const spec of SIGNALS) {
      for (const window of WINDOWS) {
        if (items.length >= limit) return items;
        const points = seriesByWindow.get(window);
        const pair = endpointPair(points, nowMs);
        if (pair === undefined) continue;
        const { prior, newest } = pair;
        const priorValue = endpointValue(prior.record, spec.section, spec.field);
        const newestValue = endpointValue(newest.record, spec.section, spec.field);
        if (priorValue === undefined || newestValue === undefined) continue;
        const evaln: SignalEvaluation = { prior, newest, priorValue, newestValue };
        if (!spec.fires(evaln)) continue;
        items.push(scorecardTrendItem(spec, window, points!, evaln, degraded, repo));
      }
    }
    // Cost-join cap: buildCostSection bounds its per-proposal
    // decision-ledger read at MAX_COST_JOIN_PROPOSALS; past it the
    // section records capped:true and a degraded sourceQuality, so
    // endpointValue — and therefore cost-rise, token-spend-rise and
    // every other cost.* read — goes dark exactly when merge volume is
    // highest. The flag is the writer's own recorded state, quoted at
    // both endpoints under the same endpoint-pair, freshness and
    // degraded-read rules; the newest endpoint's true is the claim,
    // the prior's state is context.
    for (const window of WINDOWS) {
      if (items.length >= limit) return items;
      const points = seriesByWindow.get(window);
      const pair = endpointPair(points, nowMs);
      if (pair === undefined) continue;
      const { prior, newest } = pair;
      if (costJoinCapped(newest.record) !== true) continue;
      items.push(costJoinCappedItem(window, points!, prior, newest, degraded, repo));
    }
    // Capability availability: buildCapabilitySection records state
    // 'observed' only while loadLastReport reads a persisted swe-bench
    // report; 'unavailable' covers both the 'missing' shape (no report
    // has ever been persisted, or the store lost them) and the
    // 'degraded' shape (the eval directory read threw). endpointValue's
    // healthy+complete gate returns undefined for both, so
    // capability-resolve-drop — and every numeric capability read —
    // goes permanently dark while the section stays down, and no
    // sibling signal watches section availability. The transition is
    // the claim: a prior 'observed' endpoint that went 'unavailable'
    // lost the fleet's capability measurement axis; an already-dark
    // baseline is not a new regression. Same endpoint pair, freshness
    // and limit rules as the scalar signals above.
    for (const window of WINDOWS) {
      if (items.length >= limit) return items;
      const points = seriesByWindow.get(window);
      const pair = endpointPair(points, nowMs);
      if (pair === undefined) continue;
      const { prior, newest } = pair;
      const priorCap = capabilityAvailability(prior.record);
      const newestCap = capabilityAvailability(newest.record);
      if (priorCap?.state !== 'observed' || newestCap?.state !== 'unavailable') continue;
      items.push(capabilityUnavailableItem(window, points!, prior, newest, priorCap, newestCap, degraded, repo));
    }
    // Per-engine outcome cells: the byEngine split's own regressions,
    // emitted per (engine, model) so a second lane stalling behind an
    // existing item still becomes work. Same endpoint pair, freshness
    // and limit rules as the scalar signals above.
    for (const spec of ENGINE_SIGNALS) {
      for (const window of WINDOWS) {
        if (items.length >= limit) return items;
        const points = seriesByWindow.get(window);
        const pair = endpointPair(points, nowMs);
        if (pair === undefined) continue;
        const { prior, newest } = pair;
        const priorEntries = engineSplitEntries(prior.record);
        const newestEntries = engineSplitEntries(newest.record);
        if (priorEntries === undefined || newestEntries === undefined) continue;
        for (const cell of spec.cells(priorEntries, newestEntries).slice(0, ENGINE_CELL_MAX)) {
          if (items.length >= limit) return items;
          items.push(engineScorecardItem(spec, window, points!, cell, prior, newest, degraded, repo));
        }
      }
    }
    return items;
  } catch {
    return [];
  }
}
