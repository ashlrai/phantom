/**
 * Route shadow-policy journal recurring live/shadow divergence with
 * adverse resolved outcomes → self-improvement backlog items.
 *
 * `phm route shadow eval --input <file|-> --record` (src/cli/route.ts)
 * and the daemon's route-shadow-eval-sync off-tick job
 * (src/core/router/shadow-request-sync.ts) append advisory
 * `route.shadow.v1` records per evaluation to
 * <runsDir>/metrics/route.shadow.jsonl through
 * recordShadowPolicyDecision (src/core/router/shadow-policy.ts): the
 * request's repo/task_class/work_class/tier, the eligible lane set, the live
 * router's pick (live_lane), each registered policy's pick
 * (shadow_lane), the support verdict and the per-lane outcome stats the
 * policy ranked on. The record is explicitly advisory — dispatched is
 * always false and nothing about live routing changes.
 *
 * Until now the journal's only readers were buildShadowPolicyReport
 * (`phm route shadow report --json`, also surfaced as
 * shadow_comparison inside `phm route explain --json`) — reports
 * someone had to run and read. The promotion gate inside the report
 * already demands prospective matched evidence before any live routing
 * change, yet recurring divergence between the two routers never
 * became work: a (policy, repo, task_class, work_class) cell where a
 * shadow policy keeps choosing a different lane than the live router,
 * and the jobs the live router actually ran keep resolving to
 * failures, is exactly the self-improvement signal the backlog exists
 * to carry.
 *
 * Every registered policy folds into its own cells — the feed never
 * blends picks. class-failure-avoidance's divergence says the live
 * router keeps choosing lanes the per-(repo, work_class, lane)
 * outcome evidence says fail; tune-weights' divergence says the
 * recorded `phm router tune --apply` weight proposals (replayed by
 * shadow-request-sync once metrics/router-weights.jsonl retains a
 * class-scoped proposal) strictly outrank the live lane's own weight
 * evidence on exactly the requests where live keeps failing — the
 * outcome-signal→weight pipeline's prospective verdict, previously
 * visible only in `phm route shadow report --policy tune-weights`, a
 * report someone had to run. tokens-per-merge's divergence says an
 * eligible lane's held merges recorded strictly fewer tokens per
 * merge than the live lane's in the same cohort — the efficiency
 * signal the outcome fold already carries (finish-row tokens_total)
 * finally accruing prospective matched evidence beside the
 * failure-rate and weight proposals. ci-first-pass's divergence says
 * an eligible lane's recorded CI first-pass rate in the cohort
 * strictly beat the live lane's — the CI verdict signal the outcome
 * fold already carries (ci_first_pass, the same rate the tune cohort
 * publishes as ci_first_pass_rate) finally accruing prospective
 * matched evidence beside merge rate, token cost and the weight
 * proposals. wall-time-per-merge's divergence says an eligible
 * lane's held merges recorded a strictly lower mean wall_s than the
 * live lane's in the same cohort — the delivery-speed signal the
 * outcome fold already carries (finish-row wall_s, the same figure
 * the tune cohort publishes as mean_wall_s) finally accruing
 * prospective matched evidence beside merge rate, token cost, CI
 * cleanliness and the weight proposals. review-acceptance's
 * divergence says an eligible lane's recorded cross-model review
 * accept rate in the cohort strictly beat the live lane's — the
 * review-verdict signal the outcome fold already carries
 * (cross_review approve/reject, the same tally the tune cohort
 * publishes as cross_review) finally accruing prospective matched
 * evidence beside merge rate, token cost, CI cleanliness, delivery
 * speed and the weight proposals. merge-latency's divergence says an
 * eligible lane's held merges recorded a strictly lower mean ttm_s
 * than the live lane's in the same cohort — the end-to-end
 * delivery-latency signal the outcome fold already carries
 * (jobs-ledger ttm_s/ttmS, the reward feed's timeToMergeMs fallback,
 * the same opened-to-merged figure the fleet's merge-pace readers
 * headline) finally accruing prospective matched evidence beside
 * merge rate, token cost, CI cleanliness, run wall and the weight
 * proposals. empty-finish-rate's divergence says an eligible lane's
 * recorded empty-finish rate in the cohort is strictly lower than the
 * live lane's — the per-launch productivity signal the outcome fold
 * already carries (the standing finish row's `empty` verdict, the
 * same figure the lanes block of `phm router outcomes` and
 * lane-outcomes.ts publish per lane) finally accruing prospective
 * matched evidence beside merge rate, token cost, CI cleanliness,
 * run wall, review acceptance, merge latency and the weight
 * proposals. launch-failure-rate's divergence says an eligible
 * lane's dispatched cohort outcomes recorded a strictly lower
 * launch-failure rate than the live lane's — the launch-side churn
 * signal the outcome fold already carries (the standing
 * launch_failed receipt's recorded reason, the same tallies the
 * tune cohort's launch_failures block and weight-proposals'
 * launch_fail_* figures publish per cohort) finally accruing
 * prospective matched evidence beside merge rate, token cost, CI
 * cleanliness, run wall, review acceptance, merge latency, queue
 * friction, review load and the weight proposals.
 * provider-wall-rate's divergence says an eligible lane's
 * run-evidenced cohort outcomes recorded a strictly lower
 * provider-wall rate than the live lane's — the provider-throttle
 * signal the outcome fold already carries (the standing
 * autobackoff_hold receipt's recorded pattern, the same receipts
 * provider-wall-outcomes.ts folds per (state, cohort) as advisory
 * context) finally accruing prospective matched evidence beside
 * merge rate, token cost, CI cleanliness, run wall, review
 * acceptance, merge latency, queue friction, review load, launch
 * churn and the weight proposals.
 * empty-error-rate's divergence says an eligible lane's
 * classification-evidenced cohort outcomes recorded a strictly
 * lower infra-error share of classified empty finishes than the
 * live lane's — the lane-penalizing slice of the empty-finish
 * signal the outcome fold already carries (the standing finish
 * row's classify_empty verdict: `error` over `no_diff` and
 * `unknown`, the same per-class tallies empty-class-outcomes.ts
 * folds and the tune cohort's empty_classes block publishes as
 * advisory context) finally accruing prospective matched evidence
 * beside merge rate, token cost, CI cleanliness, run wall, review
 * acceptance, merge latency, queue friction, review load, launch
 * churn, provider walls and the weight proposals.
 * pool-throttle-rate's divergence says an eligible lane's
 * run-evidenced cohort outcomes recorded a strictly lower
 * slot-throttle rate than the live lane's — the scan-time
 * provider-pressure signal the outcome fold already carries (the
 * standing `pool` receipt's recorded kind, the same receipts
 * pool-throttle-outcomes.ts folds per (state, cohort) as advisory
 * context) finally accruing prospective matched evidence beside
 * merge rate, token cost, CI cleanliness, run wall, review
 * acceptance, merge latency, queue friction, review load, launch
 * churn, provider walls, empty-error share and the weight
 * proposals. A policy whose
 * records stop
 * accruing
 * simply forms no cells; absence is never counted as agreement.
 * shadowRouteBacklogItems carries the journal into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue it
 * exactly like the sibling fleet-evidence sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail (the same 8 MiB bound the shadow report
 *    itself uses); the outcome join reads the canonical
 *    readRouterOutcomes projection — the same fold
 *    buildShadowPolicyReport joins through — and only when the journal
 *    tail already holds a cell past the disagreement/day bars, so a
 *    quiet journal never pays for the outcome read. A missing or
 *    unreadable journal yields no items.
 *  - Rows count only under the writer's contract: schema
 *    'route.shadow.v1', advisory true, dispatched false, a known
 *    shadow policy name, a routeId-shaped repo/task_class/job/lanes,
 *    a support_status inside the writer's vocabulary and a parseable
 *    `at` timestamp inside the window plus the sibling folds' five-
 *    minute future skew. Anything less is skipped — never guessed.
 *  - Only supported divergence counts. A cell's evidence is records
 *    whose support_status is 'supported' AND whose recomputed
 *    live_lane !== shadow_lane — the same disagreement rule
 *    parseShadowRecord applies (the stored disagreed flag is never
 *    trusted). insufficient_support and no_candidates rows never
 *    emit: they record absent evidence, not a routing divergence.
 *  - Cells never blend policies. The cell identity is
 *    (policy, repo, task_class, work_class): a tune-weights
 *    disagreement and a class-failure-avoidance disagreement on the
 *    same request shape are different claims about different picks,
 *    so they accrue, bar and item separately — the same per-policy
 *    scoping `phm route shadow report --policy` applies.
 *  - Adverse means resolved live failures. Each disagreed record joins
 *    its job's outcome through the same job-id map and repo-match
 *    guard buildShadowPolicyReport uses; reverted:true or merged:false
 *    is a failure, merged:true is good, anything else stays unknown.
 *    A cell emits only when failures reach the bar AND are at least
 *    half of the cell's resolved disagreed outcomes — the live lane's
 *    picks on exactly the decisions the shadow policy would have
 *    routed differently are failing at least as often as they succeed.
 *    The shadow pick's own outcome is counterfactual and unobserved;
 *    the item says so rather than claiming the alternative would have
 *    won.
 *  - Recurring means recorded across days: a cell emits only at
 *    SHADOW_ROUTE_MIN_DISAGREEMENTS supported disagreements across
 *    SHADOW_ROUTE_MIN_DAYS distinct UTC days inside the window.
 *  - Fleet machinery only: the journal describes this install's
 *    routing, so items emit only when the backlog target's repository
 *    name is 'phantom', the same last-segment rule the sibling
 *    fleet-evidence sources apply.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Dedup is downstream: item ids hash the cell identity — never
 *    the counts or timestamps — so a refresh re-derives the same ids
 *    and appendUserBacklogItems adds only what is new; a cell whose
 *    divergence resolves simply stops re-adding. The
 *    class-failure-avoidance identity is byte-identical to the
 *    pre-policy one, so items queued before per-policy folding keep
 *    their ids; every other policy's identity carries the policy
 *    name, which can never collide with it.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { routeIdSchema, routeWorkClassSchema } from '../routing/decision-schema.js';
import { readLedgerTail, readRouterOutcomes } from '../router/outcomes.js';
import {
  BATCH_RETRY_RATE_SHADOW_POLICY,
  BREAK_MASTER_RATE_SHADOW_POLICY,
  CACHE_WRITE_SHARE_SHADOW_POLICY,
  CI_FIRST_PASS_SHADOW_POLICY, CI_WALL_SHADOW_POLICY, COST_PER_MERGE_SHADOW_POLICY, CPU_FOOTPRINT_SHADOW_POLICY, DEFAULT_SHADOW_POLICY, DIFF_SIZE_SHADOW_POLICY, EMPTY_ERROR_RATE_SHADOW_POLICY, EMPTY_FINISH_RATE_SHADOW_POLICY, EMPTY_STARVATION_RATE_SHADOW_POLICY,
  isShadowPolicyName,
  type ShadowPolicyName,
  type ShadowWorkClass,
  LAUNCH_FAILURE_RATE_SHADOW_POLICY,
  LAUNCH_FOOTPRINT_SHADOW_POLICY,
  LAUNCH_GIVE_UP_RATE_SHADOW_POLICY,
  MEMORY_HEADROOM_SHADOW_POLICY,
  MODELED_COST_PER_MERGE_SHADOW_POLICY,
  MERGE_LATENCY_SHADOW_POLICY,
  MERGE_QUEUE_FRICTION_SHADOW_POLICY,
  NONZERO_EXIT_RATE_SHADOW_POLICY,
  NOOP_RATE_SHADOW_POLICY,
  NODE_FAILURE_RATE_SHADOW_POLICY,
  PASSK_SHADOW_POLICY,
  POOL_PCT_PER_MERGE_SHADOW_POLICY,
  POOL_THROTTLE_RATE_SHADOW_POLICY,
  PROVIDER_WALL_RATE_SHADOW_POLICY,
  PUBLISH_WAIT_SHADOW_POLICY,
  PUBLISH_YIELD_SHADOW_POLICY,
  QUEUE_WAIT_SHADOW_POLICY,
  QUOTA_WALL_RATE_SHADOW_POLICY,
  RECOVERY_RESPAWN_RATE_SHADOW_POLICY,
  REVERT_RATE_SHADOW_POLICY,
  REVIEW_ACCEPTANCE_SHADOW_POLICY,
  REVIEW_DEFECT_RATE_SHADOW_POLICY,
  REVIEW_LOAD_SHADOW_POLICY,
  SESSION_HANDOFF_RATE_SHADOW_POLICY,
  SESSION_POOL_LEASE_RATE_SHADOW_POLICY,
  SHADOW_POLICY_LEDGER_LIMIT,
  SHADOW_POLICY_LEDGER_RELATIVE,
  SHADOW_POLICY_RECORD_SCHEMA,
  SKIP_DECLINE_RATE_SHADOW_POLICY,
  TOKENS_PER_MERGE_SHADOW_POLICY,
  TUNE_WEIGHTS_SHADOW_POLICY,
  WALL_TIME_PER_MERGE_SHADOW_POLICY,
} from '../router/shadow-policy.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; (policy, repo, task_class, work_class) cells stay well under this on a real fleet. */
export const SHADOW_ROUTE_MAX_ITEMS = 10;
const SHADOW_ROUTE_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention, in milliseconds because the journal stamps ISO `at`. */
export const SHADOW_ROUTE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Bounded tail of the append-only journal — the same 8 MiB bound the shadow report reads. */
export const SHADOW_ROUTE_TAIL_BYTES = SHADOW_POLICY_LEDGER_LIMIT;
/** Future-skew allowance on row timestamps, the sibling folds' convention. */
const SHADOW_ROUTE_FUTURE_SKEW_MS = 300_000;
/** Supported disagreements a (policy, repo, task_class, work_class) cell needs before it counts as recurring. */
export const SHADOW_ROUTE_MIN_DISAGREEMENTS = 3;
/** Distinct UTC days the divergence must span — recurring means recorded across days. */
export const SHADOW_ROUTE_MIN_DAYS = 2;
/** Resolved live failures a cell needs before the divergence reads as adverse. */
export const SHADOW_ROUTE_MIN_FAILURES = 2;
/** The fleet's own repository label: journal evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded strings are unbounded text; flatten, scrub and cap before use. */
const MAX_NAME_CHARS = 60;
/** Distinct UTC days quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_DAYS = 4;

export interface ShadowRouteItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/route.shadow.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in milliseconds (default SHADOW_ROUTE_WINDOW_MS). */
  windowMs?: number;
  /** Journal override (default: <runsDir>/metrics/route.shadow.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default SHADOW_ROUTE_MAX_ITEMS, hard-capped). */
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

const SUPPORT_STATUSES: ReadonlySet<string> = new Set(['supported', 'insufficient_support', 'no_candidates']);

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

/** One supported disagreement awaiting its outcome join. */
interface ShadowDisagreement {
  /** The job id the record carries, or null when the eval recorded none — unjoinable stays unresolved. */
  job: string | null;
}

/** Per-(policy, repo, task_class, work_class) supported-divergence evidence inside the window. */
interface ShadowDivergenceCell {
  /** The registered policy whose pick diverged — cells never blend policies. */
  policy: ShadowPolicyName;
  repo: string;
  task_class: string;
  work_class: ShadowWorkClass | null;
  /** Supported records whose recomputed live_lane !== shadow_lane. */
  disagreements: number;
  /** The disagreed records awaiting/undergoing the outcome join. */
  pending: ShadowDisagreement[];
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
}

export interface ShadowRouteFold {
  /** Valid in-window shadow records (rows that passed the producer contract) across every registered policy. */
  records: number;
  /** Retained-tail lines that failed JSON parse or the producer contract. */
  invalidRows: number;
  /** (policy, repo, task_class, work_class) cells carrying supported divergence; the Map key prefixes the policy onto cellKey's own shape. */
  cells: Map<string, ShadowDivergenceCell>;
}

const cellKey = (repo: string, taskClass: string, workClass: ShadowWorkClass | null): string =>
  workClass === null ? `${repo}\u0000${taskClass}` : JSON.stringify([repo, taskClass, workClass]);

const isLane = (value: unknown): value is string => typeof value === 'string' && routeIdSchema.safeParse(value).success;

/**
 * Pure: fold one journal tail into per-(policy, repo, task_class, work_class)
 * supported-divergence cells — every registered policy accrues its own
 * cells so one policy's pick is never blamed on another's. Rows outside the
 * window, malformed JSON, wrong
 * schema/advisory/dispatched envelope, unknown policy names, bad
 * routeId shapes, unsupported support_status values and unparseable
 * `at` stamps are skipped; disagreement is recomputed as
 * live_lane !== shadow_lane exactly like parseShadowRecord — the
 * stored disagreed flag is never trusted — and only 'supported'
 * records with both lanes non-null count as divergence evidence.
 */
export function foldShadowJournal(text: string, nowMs: number, windowMs: number): ShadowRouteFold {
  const fold: ShadowRouteFold = { records: 0, invalidRows: 0, cells: new Map() };
  const since = nowMs - windowMs;
  const until = nowMs + SHADOW_ROUTE_FUTURE_SKEW_MS;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    // Cheap prefilter: shadow records are a minority of rows and the
    // pinned writer emits compact JSON, so '"schema":"route.shadow.v1"'
    // is verbatim.
    if (!trimmed.includes(`"schema":"${SHADOW_POLICY_RECORD_SCHEMA}"`)) continue;
    let row: unknown;
    try { row = JSON.parse(trimmed); } catch { fold.invalidRows += 1; continue; }
    if (!isRecord(row) || row['schema'] !== SHADOW_POLICY_RECORD_SCHEMA ||
        row['advisory'] !== true || row['dispatched'] !== false) {
      fold.invalidRows += 1;
      continue;
    }
    const policy = row['policy'];
    const repo = row['repo'];
    const taskClass = row['task_class'];
    const support = row['support_status'];
    const live = row['live_lane'];
    const shadow = row['shadow_lane'];
    const job = row['job'];
    const at = row['at'];
    const lanes = row['eligible_lanes'];
    if (typeof policy !== 'string' || !isShadowPolicyName(policy) ||
        typeof repo !== 'string' || !routeIdSchema.safeParse(repo).success ||
        typeof taskClass !== 'string' || taskClass === '' ||
        typeof support !== 'string' || !SUPPORT_STATUSES.has(support) ||
        (live !== null && !isLane(live)) || (shadow !== null && !isLane(shadow)) ||
        (job !== null && !isLane(job)) ||
        !Array.isArray(lanes) || !lanes.every(isLane) ||
        typeof at !== 'string') {
      fold.invalidRows += 1;
      continue;
    }
    const atMs = Date.parse(at);
    if (!Number.isFinite(atMs) || atMs < 0) {
      fold.invalidRows += 1;
      continue;
    }
    if (atMs < since || atMs > until) continue;
    // Every registered policy folds into its own cells: a disagreement
    // names that policy's pick only, so tune-weights' replay of the
    // recorded weight proposals and class-failure-avoidance's outcome
    // avoidance never blend into one verdict. Unknown policy names
    // already failed the contract check above.
    fold.records += 1;
    // Only a supported record with both lanes resolved can diverge —
    // insufficient_support echoes the live pick and no_candidates has
    // no shadow pick, so neither is routing evidence.
    if (support !== 'supported' || live === null || shadow === null || live === shadow) continue;
    // Legacy rows without a recognized class can recur only with other unknown-class rows.
    const parsedClass = routeWorkClassSchema.safeParse(row['work_class']);
    const workClass = parsedClass.success ? parsedClass.data : null;
    // The policy prefixes cellKey's own (repo, task_class, work_class)
    // shape — policy names are routeId-bounded and can never contain the
    // separator, so the prefix splits unambiguously and cells of
    // different policies on the same request shape never merge.
    const key = `${policy}|${cellKey(repo, taskClass, workClass)}`;
    let cell = fold.cells.get(key);
    if (cell === undefined) {
      cell = { policy, repo, task_class: taskClass, work_class: workClass, disagreements: 0, pending: [], days: new Set(), firstMs: null, lastMs: null };
      fold.cells.set(key, cell);
    }
    cell.disagreements += 1;
    cell.pending.push({ job: typeof job === 'string' ? job : null });
    const day = dayOf(atMs);
    cell.days.add(day);
    cell.firstMs = cell.firstMs === null ? atMs : Math.min(cell.firstMs, atMs);
    cell.lastMs = cell.lastMs === null ? atMs : Math.max(cell.lastMs, atMs);
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring adverse divergence only
// ---------------------------------------------------------------------------

/** The outcome fields the join needs — a structural subset of RouterOutcome. */
export interface ShadowRouteOutcomeRef {
  merged: boolean | null;
  reverted: boolean | null;
  repo: string | null;
  work_class?: string | null;
}

export interface ShadowRouteCell {
  /** The registered policy whose pick diverged — carried from the fold's per-policy cells. */
  policy: ShadowPolicyName;
  repo: string;
  task_class: string;
  work_class: ShadowWorkClass | null;
  /** Supported disagreements inside the window. */
  disagreements: number;
  /** Disagreed records whose job resolved to a good or failure outcome. */
  resolved: number;
  /** Resolved outcomes classified failure — reverted:true or merged:false, the report's own rule. */
  failures: number;
  /** Resolved outcomes classified good — merged:true. */
  goods: number;
  /** Disagreed records with no job or no resolved outcome — unknown stays unknown. */
  unresolved: number;
  days: string[];
  firstSeen: string | null;
  lastSeen: string | null;
  lowerBound: boolean;
}

const isoOrNull = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();

const daysText = (days: readonly string[]): string => {
  const shown = days.slice(0, MAX_PROMPT_DAYS).join(', ');
  return days.length > MAX_PROMPT_DAYS ? `${shown} (+${days.length - MAX_PROMPT_DAYS} more)` : shown;
};

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

/** The report's own outcome rule: a recorded revert or an explicit unmerged close is failure; merged is good; else unknown. */
const classifyOutcome = (o: ShadowRouteOutcomeRef): 'good' | 'failure' | null => {
  if (o.reverted === true || o.merged === false) return 'failure';
  if (o.merged === true) return 'good';
  return null;
};

/**
 * Pure: the recurring adverse cells the fold justifies. A cell emits
 * only while its supported disagreements reach
 * SHADOW_ROUTE_MIN_DISAGREEMENTS across SHADOW_ROUTE_MIN_DAYS distinct
 * UTC days AND its resolved live outcomes carry at least
 * SHADOW_ROUTE_MIN_FAILURES failures that are at least half of the
 * resolved total — the live lane failing at least as often as it
 * succeeds on exactly the decisions the shadow policy routed
 * differently. `outcomes` is the job-id → outcome map readRouterOutcomes
 * produces; the repo-match guard mirrors buildShadowPolicyReport
 * (a joined outcome with a different recorded repo never counts).
 * Sorted by failures, disagreements, then policy, repo, task_class and
 * work_class — deterministic across refreshes.
 */
export function shadowRouteCells(
  fold: ShadowRouteFold,
  outcomes?: ReadonlyMap<string, ShadowRouteOutcomeRef>,
  lowerBound = false,
): ShadowRouteCell[] {
  const cells: ShadowRouteCell[] = [];
  for (const cell of fold.cells.values()) {
    if (cell.disagreements < SHADOW_ROUTE_MIN_DISAGREEMENTS || cell.days.size < SHADOW_ROUTE_MIN_DAYS) continue;
    let resolved = 0, failures = 0, goods = 0, unresolved = 0;
    for (const pending of cell.pending) {
      const joined = pending.job !== null ? outcomes?.get(pending.job) : undefined;
      const matched = joined !== undefined && (joined.repo === null || joined.repo === cell.repo)
        && (cell.work_class === null || joined.work_class == null || joined.work_class === cell.work_class)
        ? joined : undefined;
      const verdict = matched === undefined ? null : classifyOutcome(matched);
      if (verdict === 'failure') { resolved += 1; failures += 1; }
      else if (verdict === 'good') { resolved += 1; goods += 1; }
      else unresolved += 1;
    }
    if (failures < SHADOW_ROUTE_MIN_FAILURES || failures * 2 < resolved) continue;
    cells.push({
      policy: cell.policy, repo: cell.repo, task_class: cell.task_class, work_class: cell.work_class,
      disagreements: cell.disagreements, resolved, failures, goods, unresolved,
      days: [...cell.days].sort(),
      firstSeen: isoOrNull(cell.firstMs), lastSeen: isoOrNull(cell.lastMs),
      lowerBound,
    });
  }
  return cells.sort((a, b) => b.failures - a.failures || b.disagreements - a.disagreements
    || a.policy.localeCompare(b.policy)
    || a.repo.localeCompare(b.repo) || a.task_class.localeCompare(b.task_class)
    || (a.work_class ?? '').localeCompare(b.work_class ?? ''));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

/** How each registered policy's pick is named inside item text — exhaustive over the union so a new policy must name itself here. */
const POLICY_PHRASE: Record<ShadowPolicyName, string> = {
  [DEFAULT_SHADOW_POLICY]: 'the class-failure-avoidance shadow policy',
  [TUNE_WEIGHTS_SHADOW_POLICY]: 'the tune-weights shadow policy (the recorded `phm router tune --apply` weight proposals replayed on live requests)',
  [TOKENS_PER_MERGE_SHADOW_POLICY]: 'the tokens-per-merge shadow policy (the lane whose held merges recorded the fewest tokens per merge, replayed on live requests)',
  [CI_FIRST_PASS_SHADOW_POLICY]: 'the ci-first-pass shadow policy (the lane whose recorded CI first-pass rate in the cohort is highest, replayed on live requests)',
  [WALL_TIME_PER_MERGE_SHADOW_POLICY]: 'the wall-time-per-merge shadow policy (the lane whose held merges recorded the lowest mean wall_s per merge, replayed on live requests)',
  [REVIEW_ACCEPTANCE_SHADOW_POLICY]: 'the review-acceptance shadow policy (the lane whose recorded cross-model review accept rate in the cohort is highest, replayed on live requests)',
  [MERGE_LATENCY_SHADOW_POLICY]: 'the merge-latency shadow policy (the lane whose held merges recorded the lowest mean ttm_s per merge, replayed on live requests)',
  [EMPTY_FINISH_RATE_SHADOW_POLICY]: 'the empty-finish-rate shadow policy (the lane whose cohort outcomes recorded the lowest empty-finish rate, replayed on live requests)',
  [MERGE_QUEUE_FRICTION_SHADOW_POLICY]: 'the merge-queue-friction shadow policy (the lane whose queue-observed cohort outcomes recorded the lowest merge-queue friction rate, replayed on live requests)',
  [REVIEW_LOAD_SHADOW_POLICY]: 'the review-load shadow policy (the lane whose findings-known cohort outcomes recorded the lowest mean Devin review-gate findings count, replayed on live requests)',
  [LAUNCH_FAILURE_RATE_SHADOW_POLICY]: 'the launch-failure-rate shadow policy (the lane whose dispatched cohort outcomes recorded the lowest launch-failure rate, replayed on live requests)',
  [PROVIDER_WALL_RATE_SHADOW_POLICY]: 'the provider-wall-rate shadow policy (the lane whose run-evidenced cohort outcomes recorded the lowest provider-wall rate, replayed on live requests)',
  [EMPTY_ERROR_RATE_SHADOW_POLICY]: 'the empty-error-rate shadow policy (the lane whose classification-evidenced cohort outcomes recorded the lowest infra-error share of classified empty finishes, replayed on live requests)',
  [POOL_THROTTLE_RATE_SHADOW_POLICY]: 'the pool-throttle-rate shadow policy (the lane whose run-evidenced cohort outcomes recorded the lowest slot-throttle rate, replayed on live requests)',
  [QUEUE_WAIT_SHADOW_POLICY]: 'the queue-wait shadow policy (the lane whose cohort outcomes recorded the lowest mean queue_wait_s admission latency, replayed on live requests)',
  [NONZERO_EXIT_RATE_SHADOW_POLICY]: 'the nonzero-exit-rate shadow policy (the lane whose exit-recorded cohort outcomes recorded the lowest non-clean-exit rate, replayed on live requests)',
  [REVERT_RATE_SHADOW_POLICY]: 'the revert-rate shadow policy (the lane whose merged cohort outcomes recorded the lowest merge-revert rate, replayed on live requests)',
  [PUBLISH_YIELD_SHADOW_POLICY]: 'the publish-yield shadow policy (the lane whose publish-evidenced cohort outcomes recorded the highest pr-class share at the publish station, replayed on live requests)',
  [EMPTY_STARVATION_RATE_SHADOW_POLICY]: 'the empty-starvation-rate shadow policy (the lane whose tag-evidenced cohort outcomes recorded the lowest pool_cap share of tagged empty finishes, replayed on live requests)',
  [POOL_PCT_PER_MERGE_SHADOW_POLICY]: 'the pool-pct-per-merge shadow policy (the lane whose held merges recorded the lowest mean pool_pct_used subscription-pool burn per merge, replayed on live requests)',
  [PUBLISH_WAIT_SHADOW_POLICY]: 'the publish-wait shadow policy (the lane whose cohort outcomes recorded the lowest mean publish_wait_s finish-to-publish-station latency, replayed on live requests)',
  [DIFF_SIZE_SHADOW_POLICY]: 'the diff-size shadow policy (the lane whose cohort outcomes recorded the lowest mean diff_lines additions-plus-deletions total per finished job, replayed on live requests)',
  [SESSION_HANDOFF_RATE_SHADOW_POLICY]: 'the session-handoff-rate shadow policy (the lane whose wall-check-evidenced cohort outcomes recorded the lowest session-handoff advisory rate, replayed on live requests)',
  [LAUNCH_GIVE_UP_RATE_SHADOW_POLICY]: 'the launch-give-up-rate shadow policy (the lane whose severity-resolved launch-attempt cohort outcomes recorded the lowest launch give-up share, replayed on live requests)',
  [BREAK_MASTER_RATE_SHADOW_POLICY]: 'the break-master-rate shadow policy (the lane whose merged cohort outcomes recorded the lowest recorded default-branch breakage share, replayed on live requests)',
  [CI_WALL_SHADOW_POLICY]: 'the ci-wall shadow policy (the lane whose cohort outcomes recorded the lowest mean CI wall seconds per outcome, replayed on live requests)',
  [BATCH_RETRY_RATE_SHADOW_POLICY]: 'the batch-retry-rate shadow policy (the lane whose word-evidenced cohort outcomes recorded the lowest batch-member requeue share, replayed on live requests)',
  [NOOP_RATE_SHADOW_POLICY]: 'the noop-rate shadow policy (the lane whose verdict-evidenced cohort outcomes recorded the lowest terminal no-op share, replayed on live requests)',
  [COST_PER_MERGE_SHADOW_POLICY]: 'the cost-per-merge shadow policy (the lane whose held merges recorded the lowest mean cost_usd billed spend per merge, replayed on live requests)',
  [CACHE_WRITE_SHARE_SHADOW_POLICY]: 'the cache-write-share shadow policy (the lane whose mix-evidenced cohort outcomes recorded the lowest mean tokens_cache_write / tokens_total share, replayed on live requests)',
  [RECOVERY_RESPAWN_RATE_SHADOW_POLICY]: 'the recovery-respawn-rate shadow policy (the lane whose finish-evidenced cohort outcomes recorded the lowest claude recovery-respawn rate, replayed on live requests)',
  [LAUNCH_FOOTPRINT_SHADOW_POLICY]: 'the launch-footprint shadow policy (the lane whose probe-evidenced cohort outcomes recorded the lowest mean first-minute peak process count, replayed on live requests)',
  [CPU_FOOTPRINT_SHADOW_POLICY]: 'the cpu-footprint shadow policy (the lane whose probe-evidenced cohort outcomes recorded the lowest mean first-minute CPU percent of one core, replayed on live requests)',
  [MEMORY_HEADROOM_SHADOW_POLICY]: 'the memory-headroom shadow policy (the lane whose launch-evidenced cohort outcomes recorded the highest mean launch-time host memory free percentage, replayed on live requests)',
  [PASSK_SHADOW_POLICY]: 'the passk shadow policy (the lane whose score-evidenced cohort outcomes recorded the highest mean eval pass^k score, replayed on live requests)',
  [NODE_FAILURE_RATE_SHADOW_POLICY]: 'the node-failure-rate shadow policy (the lane whose verdict-evidenced cohort outcomes recorded the lowest node-runner failure share, replayed on live requests)',
  [SESSION_POOL_LEASE_RATE_SHADOW_POLICY]: 'the session-pool-lease-rate shadow policy (the lane whose pool-evidenced cohort outcomes recorded the lowest session-pool lease-expiry share, replayed on live requests)',
  [QUOTA_WALL_RATE_SHADOW_POLICY]: 'the quota-wall-rate shadow policy (the lane whose run-evidenced cohort outcomes recorded the lowest quota-wall share — the credits_exhausted/usage_limit slice of detected pool throttles, replayed on live requests)',
  [MODELED_COST_PER_MERGE_SHADOW_POLICY]: 'the modeled-cost-per-merge shadow policy (the lane whose held merges recorded the lowest mean modeled_cost_usd modeled spend per merge, replayed on live requests)',
  [REVIEW_DEFECT_RATE_SHADOW_POLICY]: 'the review-defect-rate shadow policy (the lane whose judged, reason-evidenced cohort outcomes recorded the lowest defect-citing reject share, replayed on live requests)',
  [SKIP_DECLINE_RATE_SHADOW_POLICY]: 'the skip-decline-rate shadow policy (the lane whose decline-evidenced cohort outcomes recorded the lowest standing skip-gate decline share, replayed on live requests)',
};

const evidenceText = (policy: ShadowPolicyName): string =>
  `The evidence is metrics/route.shadow.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): \`phm route shadow eval --record\` and the daemon's route-shadow-eval-sync off-tick job append advisory route.shadow.v1 records through recordShadowPolicyDecision (src/core/router/shadow-policy.ts) — the request's repo/task_class/work_class/tier_hint, the eligible lane set, the live router's pick, the ${policy} policy's pick, the support verdict and the per-lane outcome stats it ranked on — always dispatched:false, never touching live routing. The journal's only readers were buildShadowPolicyReport (\`phm route shadow report --json\`) and the shadow_comparison inside \`phm route explain --json\` — reports someone had to run — so recurring divergence never became work.`;

const NO_CHANGE = 'If the window has rolled forward, the divergence was a one-off experiment burst, the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage), the shadow policy\'s premise no longer holds (the failure-avoidance signal was fixed or removed), or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_TUNE_WEIGHTS = 'If the window has rolled forward, a newer `phm router tune --apply` rewrote the weight journal the replay reads, the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage), the recorded proposals were retired or re-tuned so the replay premise no longer holds, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_TOKENS_PER_MERGE = 'If the window has rolled forward, the usage capture on the cheaper lane\'s finish rows degraded so its token evidence thinned below the support bar, the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage), a newer fold changed which outcomes count as held merges or recorded tokens, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_CI_FIRST_PASS = 'If the window has rolled forward, the CI-verdict coverage on the winning lane\'s outcomes thinned below the support bar (a jobs-ledger or merge-events read went dark, or the repo\'s check reporting changed so first-pass verdicts stopped recording), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage), a newer fold changed which outcomes carry a ci_first_pass verdict, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_WALL_TIME_PER_MERGE = 'If the window has rolled forward, the wall_s coverage on the faster lane\'s finish rows thinned below the support bar (a dispatcher dialect stopped stamping wall_s, or the repo\'s jobs stopped reaching finish receipts), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage), a newer fold changed which outcomes count as held merges or recorded wall_s, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_REVIEW_ACCEPTANCE = 'If the window has rolled forward, the cross-review verdict coverage on the winning lane\'s outcomes thinned below the support bar (the cross-review.jsonl join stopped resolving standing claims, or the reviewer lane\'s verdicts stopped recording approve/reject outcomes), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage), a newer fold changed which outcomes carry a cross_review verdict or which verdicts count as accept/reject, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_MERGE_LATENCY = 'If the window has rolled forward, the ttm_s coverage on the faster-landing lane\'s merges thinned below the support bar (the jobs ledger stopped recording ttm_s/ttmS on merge verdicts, or the reward feed\'s timeToMergeMs fallback stopped resolving), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage), a newer fold changed which outcomes count as held merges or recorded ttm_s, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_EMPTY_FINISH_RATE = 'If the window has rolled forward, the finish-verdict coverage on the productive lane\'s outcomes thinned below the support bar (a dispatcher dialect stopped stamping the `empty` verdict on finish rows, or the repo\'s jobs stopped reaching finish receipts), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage), a newer fold changed which outcomes carry an `empty` verdict or what counts as empty, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_MERGE_QUEUE_FRICTION = 'If the window has rolled forward, the merge-events coverage on the clean lane\'s outcomes thinned below the support bar (the merge-events.jsonl observer stopped recording, the merge queue stopped taking the repo\'s PRs, or the outcome fold\'s standing-PR join stopped resolving claims), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a master that moved fast enough to conflict every lane alike), a newer fold changed which merge_queue receipts count as friction or which outcomes carry the join, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_REVIEW_LOAD = 'If the window has rolled forward, the review-signal coverage on the light lane\'s outcomes thinned below the support bar (the devin/review-signals.jsonl gate stopped observing the repo\'s PRs, the findings fetch started failing so observations carry null counts, or the outcome fold\'s standing-PR join stopped resolving claims), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage), a newer fold changed which review_load observations count as findings-known or which outcomes carry the join, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_LAUNCH_FAILURE_RATE = 'If the window has rolled forward, the dispatch-evidence coverage on the clean lane\'s outcomes thinned below the support bar (the claim/batch_claim receipts stopped surviving in the retained jobs.jsonl tail, or the launch_failed receipts stopped recording classified reasons), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage), a newer fold changed which outcomes count as dispatched or which launch_failed receipts count as failures, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_PROVIDER_WALL_RATE = 'If the window has rolled forward, the run-evidence coverage on the clean lane\'s outcomes thinned below the support bar (the claim/batch_claim receipts stopped surviving in the retained jobs.jsonl tail, or the autobackoff_hold receipts stopped recording classified provider-wall patterns), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a provider-side throttle that hit every lane alike), a newer fold changed which outcomes count as run-evidenced or which hold receipts count as walls, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_EMPTY_ERROR_RATE = 'If the window has rolled forward, the finish-classification coverage on the clean lane\'s outcomes thinned below the support bar (a dispatcher dialect stopped stamping empty_class on finish rows, or the repo\'s jobs stopped reaching finish receipts), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a provider-side outage that hit every lane alike), a newer fold changed which outcomes carry an empty_class verdict or what counts as an error-class empty, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_POOL_THROTTLE_RATE = 'If the window has rolled forward, the run-evidence coverage on the clean lane\'s outcomes thinned below the support bar (the claim/batch_claim receipts stopped surviving in the retained jobs.jsonl tail, or the per-tick ratelimited() scan stopped appending pool receipts), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a provider-side throttle that hit every lane alike), a newer fold changed which outcomes count as run-evidenced or which pool receipts count as throttle detections, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_QUEUE_WAIT = 'If the window has rolled forward, the queue-wait coverage on the fast lane\'s outcomes thinned below the support bar (the jobs ledger stopped recording arrival/dispatch boundary stamps, or the retained tail dropped the rows that carried them), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a fleet-wide queue surge that hit every lane alike), a newer fold changed which outcomes carry a queue_wait_s or how the boundary pair derives it, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_NONZERO_EXIT_RATE = 'If the window has rolled forward, the exit-status coverage on the clean lane\'s outcomes thinned below the support bar (a dispatcher dialect stopped stamping exit_code on finish rows, or the repo\'s jobs stopped reaching finish receipts), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a provider-side outage that hit every lane alike), a newer fold changed which outcomes carry an exit_code or what counts as a recorded exit status, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_REVERT_RATE = 'If the window has rolled forward, the merge-verdict coverage on the durable lane\'s outcomes thinned below the support bar (the jobs ledger stopped recording merge verdicts, or the repo\'s PRs stopped reaching merge or revert evidence in the retained tail), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a repo-wide revert wave that hit every lane alike), a newer fold changed which outcomes count as merged or which rows count as reverts, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_PUBLISH_YIELD = 'If the window has rolled forward, the publish-verdict coverage on the high-yield lane\'s outcomes thinned below the support bar (the reap-one.sh RESULT-line fold stopped writing publish receipts, or the repo\'s jobs stopped reaching the publish station inside the retained tail), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a publish-gate change or fleet-side retirement wave that hit every lane alike), a newer fold changed which outcomes carry a publish_class or what counts as a recorded verdict, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_EMPTY_STARVATION = 'If the window has rolled forward, the empty-tag coverage on the clean lane\'s outcomes thinned below the support bar (the empty-tag-sync off-tick job or `phm jobs empty --record` stopped writing job.empty-tag.v1 rows, or the repo\'s jobs stopped finishing empty inside the retained tail), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a fleet-wide quota squeeze that starved every lane alike), a newer fold changed which outcomes carry an empty_tag or what counts as a recorded tag, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_POOL_PCT = 'If the window has rolled forward, the pool-pct coverage on the efficient lane\'s merges thinned below the support bar (the reward-signals feed stopped recording cost.pctUsedDelta, the usage readings stopped resolving the pool window so pctUsedDelta reads null, or the repo\'s held merges stopped carrying reward rows inside the retained tail), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a shared subscription pool whose concurrent burn hit every lane alike), a newer fold changed which outcomes count as held merges or recorded pool_pct_used, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_PUBLISH_WAIT = 'If the window has rolled forward, the publish-wait coverage on the fast lane\'s outcomes thinned below the support bar (the jobs ledger stopped recording finish/publish boundary stamps, the publish station stopped consuming finished work inside the retained tail, or a dispatcher dialect stopped stamping the boundary events the pair derives from), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a fleet-wide publish-station backlog that hit every lane alike), a newer fold changed which outcomes carry a publish_wait_s or how the boundary pair derives it, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_DIFF_SIZE = 'If the window has rolled forward, the diff-size coverage on the small-diff lane\'s outcomes thinned below the support bar (the jobs ledger stopped recording finish-row diff metrics, a dispatcher dialect stopped stamping job_diff_metrics, or the retained tail aged out the finish rows carrying them), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a work_class cohort whose tasks genuinely differ in scope so the size gap reflects task mix rather than lane discipline), a newer fold changed which outcomes carry diff_lines or how job_diff_metrics measures the final tree, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_SESSION_HANDOFF = 'If the window has rolled forward, the handoff coverage on the clean lane\'s outcomes thinned below the support bar (the session_handoff_advisory producers stopped writing jobs-ledger or work-market rows, the retained tail aged out the claim, route_decision and advisory rows that mark a live wall-check channel, or the repo\'s jobs stopped reaching dispatch inside the retained tail), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a provider-side quota squeeze or auth outage that hit every lane alike), a newer fold changed which outcomes carry handoff_trigger or what counts as a recorded advisory channel, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_LAUNCH_GIVE_UP = 'If the window has rolled forward, the launch-attempt coverage on the clean lane\'s outcomes thinned below the support bar (the claim/batch_claim receipts stopped surviving in the retained jobs.jsonl tail, the launch_failed receipts stopped recording classified action verdicts, or the repo\'s jobs stopped reaching dispatch inside the retained tail), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a provider-side quota squeeze or a shared launch-infrastructure outage that hit every lane alike), a newer fold changed which outcomes count as dispatched or which launch_failed receipts carry a severity verdict, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_BREAK_MASTER = 'If the window has rolled forward, the merge-verdict or incident coverage on the clean lane\'s outcomes thinned below the support bar (the jobs ledger stopped recording merge verdicts, the red-master.jsonl journal stopped recording culprit PRs or the outcome fold\'s standing-PR join stopped resolving claims, or the repo\'s PRs stopped reaching merge or breakage evidence in the retained tail), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a repo-wide breakage wave that hit every lane alike), a newer fold changed which outcomes count as merged or which red-master rows count as culprit incidents, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_CI_WALL = 'If the window has rolled forward, the CI-boundary coverage on the fast lane\'s outcomes thinned below the support bar (the jobs ledger stopped recording ci_start/ci_complete boundary stamps, a dispatcher dialect stopped stamping them or the reward-signal ciWallMs fallback stopped resolving, or the repo\'s PRs stopped reaching check evidence in the retained tail), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a repo-wide CI slowdown or runner-queue surge that hit every lane alike), a newer fold changed which outcomes carry a ci_wall_s or how the boundary pair derives it, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const NO_CHANGE_BATCH_RETRY = 'If the window has rolled forward, the task_outcome coverage on the clean lane\'s outcomes thinned below the support bar (the batcher stopped writing task_outcome rows, the jobs ledger stopped retaining them, the repo\'s jobs stopped running batched inside the retained tail, or a dispatcher dialect stopped stamping the member session\'s end-of-session word), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a batch stall or dispatch outage that hit every lane alike), a newer fold changed which outcomes carry a task_outcome or what counts as a recognized batcher.OUTCOMES word, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_NOOP = 'If the window has rolled forward, the no-op verdict coverage on the clean lane\'s outcomes thinned below the support bar (dispatchd stopped writing the empty-family DONE-NOOP rows, the jobs ledger stopped retaining them, the repo\'s jobs stopped hitting already-resolved targets inside the retained tail, or a dispatcher dialect stopped stamping the launch-decision receipts that supersede the verdict), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a repo-wide stale-queue episode or restock retirement wave that hit every lane alike), a newer fold changed which outcomes carry a standing noop verdict or what counts as a recognized empty-family phase, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_COST = 'If the window has rolled forward, the cost coverage on the cheap lane\'s merges thinned below the support bar (the api-spend.jsonl ledger stopped recording or naming job costs, explicit cost fields stopped appearing on jobs rows, the repo\'s held merges stopped carrying cost evidence inside the retained tail, or a billing/provider change moved every lane\'s recorded spend alike), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a repo-wide price change that hit every lane alike), a newer fold changed which outcomes count as held merges or recorded cost_usd, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_CACHE_WRITE = 'If the window has rolled forward, the token-mix coverage on the light-write lane\'s outcomes thinned below the support bar (finish rows stopped carrying the full usage breakdown — the tokens_in/out pair or the cache_read/cache_write components — a dispatcher dialect stopped stamping them, the provider usage feed went partial so the breakdown stopped validating, or the retained tail aged out the finish rows carrying them), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a repo-wide prompt-shape change that moved every lane\'s cache behavior alike), a newer fold changed which outcomes count as mix-known or what the producer\'s validity rule requires, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_RECOVERY_RESPAWN = 'If the window has rolled forward, the finish-verdict or recovery-receipt coverage on the clean lane\'s outcomes thinned below the support bar (a dispatcher dialect stopped stamping exit_code or the empty verdict on finish rows, the claude_recoveries() scan or the claude_recovery spawn receipt stopped recording, or the retained tail aged out the finish and recovery rows carrying them), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a provider-side outage or a repo-wide prompt-shape change that emptied every lane\'s finishes alike), a newer fold changed which outcomes count as finish-evidenced or what the claude_recovery receipt marks, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_LAUNCH_PROC = 'If the window has rolled forward, the launch-probe coverage on the light lane\'s outcomes thinned below the support bar (the launch-cost.jsonl probe stopped running or stopped resolving launchIds to jobs, a dispatcher dialect stopped carrying the claim fields the probe requires, the launch path moved to a launch shape the probe never covered, or the retained tail aged out the launch-cost and jobs rows carrying them), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a repo-wide launch-shape change that fattened every lane\'s first minute alike), a newer fold changed which outcomes carry a launch_peak_processes or what the producer\'s measured/partial contract requires, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_CPU_FOOTPRINT = 'If the window has rolled forward, the launch-probe coverage on the light lane\'s outcomes thinned below the support bar (the launch-cost.jsonl probe stopped running or stopped resolving launchIds to jobs, a dispatcher dialect stopped carrying the claim fields the probe requires, the launch path moved to a launch shape the probe never covered, or the retained tail aged out the launch-cost and jobs rows carrying them), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a repo-wide launch-shape change that fattened every lane\'s first minute alike), a newer fold changed which outcomes carry a launch_mean_cpu_pct or what the producer\'s measured/partial contract requires, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_MEMORY_HEADROOM = 'If the window has rolled forward, the launch-receipt coverage on the headroom lane\'s outcomes thinned below the support bar (dispatchd stopped stamping mem_free_pct on `launch` rows or the mem() probe stopped measuring, a dispatcher dialect stopped carrying host readings — the node session pool\'s `launch` events and remote executors never did — the launch path moved to a shape whose rows carry no posture, or the retained tail aged out the launch and jobs rows carrying them), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a repo-wide launch-timing change that pressed every lane\'s dispatches alike, or host memory pressure that is owner-side machine state this repo does not own), a newer fold changed which outcomes carry a launch_mem_free_pct or what the newest-launch-stands rule requires, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_PASSK = 'If the window has rolled forward, the eval-score coverage on the winning lane\'s outcomes thinned below the support bar (the eval.lane-scores.v1 projection stopped publishing or went missing/degraded so every passk join reads null, the outcome fold\'s laneScoreLookup stopped resolving pairs — a renamed lane or model, an ambiguous (lane, model) row — or the retained tail aged out the outcomes whose pairs carried scores), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a repo-wide eval-projection change that re-scored every lane alike), a newer eval re-scored the projection so the cohort means moved, a newer fold changed which outcomes carry a passk or what the join requires, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_NODE_FAILURE = 'If the window has rolled forward, the node-verdict coverage on the clean lane\'s outcomes thinned below the support bar (the node runner stopped appending phm-node-runner.v1 finish rows, the retained jobs.jsonl tail aged out the rows carrying them, the repo\'s work stopped offloading to the node pool inside the window, or a runner dialect stopped stamping the closed succeeded/fenced/failed vocabulary), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, shared node-pool infrastructure or pack defects that failed every lane\'s offloaded work alike), a newer fold changed which outcomes carry a node_outcome or what the newest-recognized-row rule requires, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_SESSION_POOL = 'If the window has rolled forward, the pool-finish coverage on the clean lane\'s outcomes thinned below the support bar (the session pool stopped appending fleet.session-pool.v1 finish rows, the retained jobs.jsonl tail aged out the rows carrying them, the repo\'s work stopped running session-pooled inside the window, or a pool dialect stopped stamping the closed completed/lease-expiry vocabulary), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, shared session-pool churn or capacity fences that expired every lane\'s pooled sessions alike), a newer fold changed which outcomes carry a session_pool_outcome or what the newest-recognized-row rule requires, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_QUOTA_WALL = 'If the window has rolled forward, the run-evidence coverage on the clean lane\'s outcomes thinned below the support bar (the claim/batch_claim receipts stopped surviving in the retained jobs.jsonl tail, or the pool receipts stopped recording a pool_kind inside the closed CLS vocabulary), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a fleet-wide allowance squeeze or plan change that hit every lane alike), a newer fold changed which outcomes count as run-evidenced or which pool_kind classes count as quota walls, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_MODELED_COST = 'If the window has rolled forward, the modeled-cost coverage on the cheap lane\'s merges thinned below the support bar (the job-cost-model ledger stopped recording modeledValueUsd or stopped joining its finish rows to job ids, the model price book or plan-window share inputs stopped resolving so modeled values went dark, the repo\'s held merges stopped carrying modeled cost evidence inside the retained tail, or a billing/provider change moved every lane\'s recorded modeled spend alike), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a repo-wide price change that hit every lane alike), a newer fold changed which outcomes count as held merges or recorded modeled_cost_usd, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_REVIEW_DEFECT = 'If the window has rolled forward, the review-reason coverage on the clean lane\'s outcomes thinned below the support bar (the cross-review.jsonl join stopped resolving standing claims, the reviewer stopped appending reason codes so rejects read null, or the repo\'s PRs stopped reaching cross-review verdicts inside the retained tail), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a repo-wide review-policy change that moved every lane\'s reject reasons alike), a newer fold changed which outcomes carry a cross_review verdict or which reason codes count as defect findings, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';
const NO_CHANGE_SKIP_DECLINE = 'If the window has rolled forward, the decline-verdict coverage on the clean lane\'s outcomes thinned below the support bar (dispatchd\'s empty_gate/precheck skip paths or restock\'s empty gate stopped writing skipped_empty/precheck_skip receipts, the jobs ledger stopped retaining them, the repo\'s jobs stopped reaching the gate inside the retained tail, or a dispatcher dialect stopped stamping the launch-decision rows that supersede a decline), the resolved failures trace to causes outside lane choice (a bad prompt, a flaky suite, an owner-side outage, a fleet-wide stale-queue episode or restock retirement wave that declined every lane\'s work alike), a newer fold changed which outcomes carry a standing skipped verdict or what supersedes it, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const pct = (part: number, whole: number): string =>
  whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : 'unknown';

const cellDays = (cell: ShadowRouteCell): string =>
  `across ${cell.days.length} UTC day(s) (${daysText(cell.days)})`;

/** The investigation paragraph names the policy's own mechanism and the evidence that could make its pick wrong. */
function investigationText(cell: ShadowRouteCell): string {
  if (cell.policy === TOKENS_PER_MERGE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the cheaper-merge lane: the tokens-per-merge policy ranks each eligible lane by the mean recorded tokens_total over its held merges in the request's (repo, work_class) cohort — the same conditioning tune.ts applies to cost_per_merged_usd, in the consumption unit finish rows record across lanes — and disagrees when an evidenced lane strictly undercut the live lane's recorded merge cost. Check whether the token evidence is real (usage_source coverage on the winning lane's finish rows, a work_class cohort large enough for the mean to mean anything, cache-read heavy lanes whose tokens_total overstates fresh-input cost), whether live routing has any efficiency signal at all today (weight-proposals and the tune report carry the same per-cohort usage figures as advisory context only — nothing routes on them), or whether the cheaper lane's merges succeed for reasons outside efficiency (easier jobs self-selected into its cohort). If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes recorded per-merge token cost; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_TOKENS_PER_MERGE}`;
  }
  if (cell.policy === TUNE_WEIGHTS_SHADOW_POLICY) {
    return `Investigate whether the recorded weight proposals or the live scorer is wrong: the tune-weights policy replays the router.weights.v1 multipliers \`phm router tune --apply\` last wrote (src/core/router/tune.ts → metrics/router-weights.jsonl, folded by tune-weight-ledger.ts into the policy's evidence table) — a supported disagreement means a recorded proposal strictly outranked the live lane's own weight evidence on this class. Check whether the proposals' outcome evidence is stale or misjoined (work_class joins come from jobs.jsonl rows and work-market route_decision rows; lane eligibility and hysteresis may exclude evidence), whether live routing should consume the replay's verdict through the same prospective matched-evidence gate the shadow report applies, or whether the proposals should be re-tuned or retired. If the outcome evidence itself is wrong (misjoined jobs, a repo-match guard dropping rows, a work_class that never populates), fix the join; if the recorded weights genuinely disagree with live on failing picks, propose the smallest routing change the evidence supports. ${NO_CHANGE_TUNE_WEIGHTS}`;
  }
  if (cell.policy === CI_FIRST_PASS_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the cleaner-CI lane: the ci-first-pass policy ranks each eligible lane by the recorded ci_first_pass rate over its cohort outcomes in the request's (repo, work_class) — the same coverage rule and figure the tune cohort's ci_first_pass_rate reports, counting every member outcome carrying a verdict, held merges and resolved failures alike — and disagrees when an evidenced lane strictly out-passed the live lane's recorded first-pass rate. Check whether the CI evidence is real (ci_first_pass coverage on the winning lane's outcomes — jobs-ledger verdicts and the merge-events first-pass fallback — a work_class cohort large enough for the rate to mean anything, a repo whose checks changed so verdicts stopped recording), whether live routing has any CI-quality signal at all today (weight-proposals and the tune report carry the same per-cohort ci_first_pass_rate as advisory context only — nothing routes on it), or whether the cleaner lane's first passes come from easier work self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded CI first-pass rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_CI_FIRST_PASS}`;
  }
  if (cell.policy === WALL_TIME_PER_MERGE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the faster-merge lane: the wall-time-per-merge policy ranks each eligible lane by the mean recorded wall_s over its held merges in the request's (repo, work_class) cohort — the same held-merge conditioning tokens-per-merge applies, in the run's own wall-clock seconds finish rows record across lanes — and disagrees when an evidenced lane strictly undercut the live lane's recorded merge wall. Check whether the wall evidence is real (wall_s coverage on the winning lane's finish rows — the dispatcher's launch/log-mtime measurement, a work_class cohort large enough for the mean to mean anything, per-lane max_runtime_s overrides or job mixes that make raw wall incomparable across lanes), whether live routing has any delivery-speed signal at all today (weight-proposals and the tune report carry the same per-cohort mean_wall_s as advisory context only — nothing routes on it; ttm_s and the phase waits are recorded but measure queue, review and CI time outside the lane's own run), or whether the faster lane's merges succeed for reasons outside speed (easier jobs self-selected into its cohort, a lane whose finishes only look fast because its slow jobs failed before finishing). If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded per-merge wall time; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_WALL_TIME_PER_MERGE}`;
  }
  if (cell.policy === REVIEW_ACCEPTANCE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the higher-acceptance lane: the review-acceptance policy ranks each eligible lane by the recorded cross-model review accept rate over its cohort outcomes in the request's (repo, work_class) — approve over the approve/reject verdicts its standing pull requests carry, the same coverage rule and tally the tune cohort's cross_review reports; failed/skipped rows are recorded non-verdicts and never enter the rate — and disagrees when an evidenced lane strictly out-accepted the live lane's recorded review verdicts. Check whether the review evidence is real (cross_review coverage on the winning lane's outcomes — the cross-review.jsonl join resolving standing claims, a work_class cohort large enough for the rate to mean anything, a reviewer whose verdict vocabulary changed so approve/reject stopped recording), whether live routing has any review-quality signal at all today (weight-proposals and the tune report carry the same per-cohort cross_review tally as advisory context only — nothing routes on it), or whether the accepted lane's verdicts come from easier work self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded review accept rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_REVIEW_ACCEPTANCE}`;
  }
  if (cell.policy === MERGE_LATENCY_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the faster-landing lane: the merge-latency policy ranks each eligible lane by the mean recorded ttm_s over its held merges in the request's (repo, work_class) cohort — the opened-to-merged seconds the jobs ledger's ttm_s/ttmS dialect and the reward feed's timeToMergeMs fallback record, the same held-merge conditioning tokens-per-merge and wall-time-per-merge apply — and disagrees when an evidenced lane strictly undercut the live lane's recorded merge latency. Unlike wall_s this figure also carries the queue, review and CI waits outside the lane's own run — that is the point, it measures how fast a lane's work actually lands — so check whether the latency differences are lane-attributable at all (a lane whose diffs pass CI first and draw clean reviews genuinely lands sooner; merge-queue congestion and reviewer availability are shared waits the (repo, work_class) cohort only partly controls), whether the ttm evidence is real (ttm_s coverage on the winning lane's merge verdicts — a work_class cohort large enough for the mean to mean anything, a merge-events or jobs-ledger read that stopped stamping ttm_s), whether live routing has any end-to-end delivery-speed signal at all today (weight-proposals and the tune report carry per-cohort figures as advisory context only — nothing routes on them), or whether the faster lane's merges succeed for reasons outside speed (easier jobs self-selected into its cohort). If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded per-merge latency; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_MERGE_LATENCY}`;
  }
  if (cell.policy === EMPTY_FINISH_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-empty-finish lane: the empty-finish-rate policy ranks each eligible lane by the recorded empty-finish rate over its cohort outcomes in the request's (repo, work_class) — empty===true over the outcomes whose standing finish row recorded the verdict, the same coverage rule and figure the lanes block of \`phm router outcomes\` and lane-outcomes.ts report — and disagrees when an evidenced lane strictly undercut the live lane's recorded empty finishes. This is the per-launch productivity signal merge rate structurally cannot see: a finish that produced no diff never opens a pull request, so its outcome resolves 'unknown' and never counts as a failure — a lane could merge every resolved job it ever finished and still burn a third of its launches on empty diffs. Check whether the empty evidence is real (finish-row \`empty\` verdict coverage on the winning lane's outcomes — a work_class cohort large enough for the rate to mean anything, a dispatcher dialect that stopped stamping the verdict, jobs that legitimately finish empty on this class), whether live routing has any per-launch productivity signal at all today (weight-proposals and the tune report carry the same per-cohort empty tallies as advisory context only — nothing routes on them; the dispatcher's own empty_error_rate rollup and the lane-yield verdict's low-yield bar are fleet-level gates, not route-decision evidence), or whether the productive lane's clean record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded empty-finish rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_EMPTY_FINISH_RATE}`;
  }
  if (cell.policy === MERGE_QUEUE_FRICTION_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-friction lane: the merge-queue-friction policy ranks each eligible lane by the recorded merge-queue friction rate over its cohort outcomes in the request's (repo, work_class) — the share of queue-observed outcomes (merge_queue non-null: the merge-events.jsonl join found at least one qualifying row for the standing PR) whose PR recorded at least one friction event, a blocked reason, conflict, failed check observation, merge retry or retry failure, or recut request — and disagrees when an evidenced lane strictly undercut the live lane's recorded queue friction. This is the post-publish queue-cost signal merge rate and ci-first-pass cannot see: ci_first_pass scores the PR's own recorded CI verdict while this measures what the queue itself made the PR's journey cost — late required-check failures, conflicts with a moving master, retry cycles, recut requests — and merge-latency scores how long the journey took while this scores how much the PR had to fight. Check whether the friction evidence is real (merge-events coverage on the clean lane's outcomes — merge_queue_known tallies per lane, a work_class cohort large enough for the rate to mean anything, a merge-queue observer that stopped recording or a repo whose PRs stopped reaching the queue), whether the friction is lane-attributable at all (a lane whose diffs genuinely collide with a fast-moving master reads friction no routing choice removes; shared queue congestion hits every lane alike), whether live routing has any queue-friction signal at all today (weight-proposals and the tune report carry the same per-cohort merge_queue tallies as advisory context only — nothing routes on them), or whether the clean lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded merge-queue friction rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_MERGE_QUEUE_FRICTION}`;
  }
  if (cell.policy === REVIEW_LOAD_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lighter-review lane: the review-load policy ranks each eligible lane by the mean recorded Devin review-gate findings count over its findings-known cohort outcomes in the request's (repo, work_class) — the devin-ai-integration[bot] item count each standing pull request's newest triggered observation pinned to its observed head, joined through review_load on the outcome fold — and disagrees when an evidenced lane strictly undercut the live lane's recorded review findings. This is the review-BURDEN signal review-acceptance cannot see: that policy scores the cross-model approve/reject verdict while this measures how much automated review attention the lane's pull requests attracted — findings-heavy heads drew more bot comment and review items, the recorded proxy for first-pass cleanliness the merge queue then has to work through. Check whether the findings evidence is real (review_load coverage on the light lane's outcomes — review_load_known tallies per lane, a work_class cohort large enough for the mean to mean anything, a review-signals gate that started refusing or whose findings fetch started failing so observations stopped carrying counts), whether the load is lane-attributable at all (a lane whose diffs genuinely need more review attention reads findings no routing choice removes; a repo whose review bot changed its item vocabulary shifts every lane's count alike), whether live routing has any review-load signal at all today (weight-proposals and the tune report carry the same per-cohort review_load tallies as advisory context only — nothing routes on them), or whether the light lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded review findings mean; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_REVIEW_LOAD}`;
  }
  if (cell.policy === LAUNCH_FAILURE_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-launch-churn lane: the launch-failure-rate policy ranks each eligible lane by the recorded launch-failure rate over its dispatched cohort outcomes in the request's (repo, work_class) — launch_fail_reason-carrying outcomes over the outcomes whose retained window records a launch attempt (a surviving claim or batch_claim receipt, or a launch_failed receipt proving post-claim execution) — and disagrees when an evidenced lane strictly undercut the live lane's recorded launch failures. This is the launch-side churn signal merge rate and failure_class structurally cannot see: a job whose first launch died retryable and whose retry merged reads a clean held merge — merge rate scores the outcome, failure_class joins only the give_up deaths that never retried, and empty-finish-rate scores the finish the retry eventually produced — while this measures the attempts themselves, the same launch_failed receipts the tune cohort's launch_failures block and weight-proposals' launch_fail_* tallies already publish per cohort as advisory context. Check whether the churn evidence is real (launch_known/launch_fail_rate tallies per lane — the claim and launch_failed receipts surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the rate to mean anything, a dispatcher dialect that stopped stamping classified launch_failed reasons), whether the churn is lane-attributable at all (a lane whose launches die on a saturated host, a provider outage or shared launch infrastructure reads failures no routing choice removes; per-lane launcher differences — model, max_runtime, precheck path — are the attributable residue), whether live routing has any launch-churn signal at all today (weight-proposals and the tune report carry the same per-cohort launch_fail_* tallies as advisory context only — nothing routes on them; the dispatcher's own autobackoff lane holds react to provider walls and auth failures but not to the classified retry churn this measures), or whether the clean lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded launch-failure rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_LAUNCH_FAILURE_RATE}`;
  }
  if (cell.policy === PROVIDER_WALL_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-wall lane: the provider-wall-rate policy ranks each eligible lane by the recorded provider-wall rate over its run-evidenced cohort outcomes in the request's (repo, work_class) — provider_wall_pattern-carrying outcomes over the outcomes whose retained window records the job ran (a surviving claim or batch_claim receipt, or a provider-wall hold receipt proving post-claim execution) — and disagrees when an evidenced lane strictly undercut the live lane's recorded provider walls. This is the provider-throttle signal merge rate, launch churn and CI cleanliness structurally cannot see: a job whose run hit a usage-limit or auth-failure wall, recovered and merged reads a clean held merge everywhere else — the lane burned the autobackoff hold window and possibly retried attempts the merge verdict cannot see — while this measures the walls themselves, the same autobackoff_hold receipts provider-wall-outcomes.ts already folds per (state, cohort) and the outcome fold joins as provider_wall_trigger/provider_wall_pattern/provider_wall_lane. Check whether the wall evidence is real (provider_wall_known/provider_wall_rate tallies per lane — the claim and autobackoff_hold receipts surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the rate to mean anything, a dispatcher dialect that stopped stamping classified wall patterns), whether the walls are lane-attributable at all (a lane whose runs die on a provider-side outage or a shared quota pool reads walls no routing choice removes; per-lane model, quota-pool and account differences are the attributable residue; a fleet-wide throttle hits every lane alike), whether live routing has any provider-wall-rate signal at all today (the dispatcher's own autobackoff holds react to walls reactively per event — nothing ranks lanes on their recorded wall incidence as route-decision evidence), or whether the clean lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded provider-wall rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_PROVIDER_WALL_RATE}`;
  }
  if (cell.policy === EMPTY_ERROR_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-infra-error lane: the empty-error-rate policy ranks each eligible lane by the recorded infra-error share of classified empty finishes over its classification-evidenced cohort outcomes in the request's (repo, work_class) — empty_class==='error' over the outcomes whose standing finish row recorded an empty-diff classification (the classify_empty verdict's nonzero-exit-or-pool-error share, isolated from the healthy no_diff no-ops and the unknown capture gaps the same denominator holds) — and disagrees when an evidenced lane strictly undercut the live lane's recorded error-class share. This is the lane-penalizing slice of the empty-finish signal empty-finish-rate cannot isolate: that policy scores every recorded empty finish alike while this measures only the finishes that carried a nonzero exit or a recorded pool error — the same empty_error_rate share the dispatcher's own 24h rollup treats as the lane-health negative, and the same per-class tallies empty-class-outcomes.ts folds over the retained window and the tune cohort's non-held empty_classes block publishes as advisory context. Check whether the classification evidence is real (empty_error_known/empty_error_rate tallies per lane — the finish receipts surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the rate to mean anything, a dispatcher dialect that stopped stamping classified empty_class verdicts), whether the error share is lane-attributable at all (a lane whose finishes die on a saturated host, a provider outage or shared launch infrastructure reads error-class empties no routing choice removes; per-lane launcher and model differences are the attributable residue; a fleet-wide outage hits every lane alike), whether live routing has any empty-error-rate signal at all today (weight-proposals and the tune report carry the same per-cohort empty-class tallies as advisory context only — nothing routes on them; the dispatcher's own lane-yield verdict reacts to low yield reactively but never ranks lanes on their recorded error-class share as route-decision evidence), or whether the clean lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded empty-error rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_EMPTY_ERROR_RATE}`;
  }
  if (cell.policy === POOL_THROTTLE_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-throttle lane: the pool-throttle-rate policy ranks each eligible lane by the recorded slot-throttle rate over its run-evidenced cohort outcomes in the request's (repo, work_class) — pool_kind-carrying outcomes over the outcomes whose retained window records the job ran (a surviving claim or batch_claim receipt, a provider-wall hold receipt, or a pool receipt itself — the ratelimited() scan's detection-time proof it only writes for a launched job's error-log tail) — and disagrees when an evidenced lane strictly undercut the live lane's recorded throttle detections. This is the scan-time provider-pressure signal provider-wall-rate cannot isolate: that policy counts only the confirmed autobackoff_hold walls the dispatcher already reacted to, while this counts every throttle detection the per-tick ratelimited() scan recorded — the recovered runs that never earned a hold, the in-flight runs mid-detection, and the finished runs whose finish row never recorded pool_error all carry the same pool receipt in the producer's closed CLS vocabulary (credits_exhausted, usage_limit, model_capacity, rate_limit). Check whether the throttle evidence is real (pool_throttle_known/pool_throttle_rate tallies per lane — the pool receipts surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the rate to mean anything, a ratelimited() scan that stopped appending receipts or a detector dialect that stopped matching the provider-limit patterns), whether the throttles are lane-attributable at all (a lane whose runs hit a provider-side quota pool or a fleet-wide capacity squeeze reads throttles no routing choice removes; per-lane model, quota-pool and account differences are the attributable residue; a shared provider throttle hits every lane alike), whether live routing has any slot-throttle signal at all today (pool-throttle-outcomes.ts folds the same receipts per (state, cohort) and weight-proposals/tune carry them as advisory context only — nothing routes on them; the dispatcher's own autobackoff holds react to confirmed walls per event, not to scan-time detections), or whether the clean lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded slot-throttle rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_POOL_THROTTLE_RATE}`;
  }
  if (cell.policy === QUEUE_WAIT_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-wait lane: the queue-wait policy ranks each eligible lane by the mean recorded queue_wait_s over its cohort outcomes in the request's (repo, work_class) — the arrival-to-first-dispatch seconds the jobs-ledger enqueue/enqueued/queued → claim/batch_claim/launch boundary pair records (earliest dispatch minus latest arrival at or before it) — and disagrees when an evidenced lane strictly undercut the live lane's recorded admission latency. This is the pre-dispatch wait signal merge rate, launch churn, wall time and CI cleanliness structurally cannot see: a job that sat hours in queue behind a congested lane and then merged clean reads a healthy held merge everywhere else — the admission latency the merge verdict cannot see, and for an outside contributor's PR the largest single latency component before any lane even starts work — while this measures the waits themselves, the same queue_wait_s the outcome fold joins per job, phase-times-outcomes.ts bands per (phase, duration) cell, and the tune cohort's phase_times block publishes as advisory context. Check whether the wait evidence is real (queue_wait_known/queue_wait_s_mean tallies per lane — the arrival and dispatch boundary stamps surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the mean to mean anything, a dispatcher dialect that stopped stamping enqueue or claim events), whether the waits are lane-attributable at all (queue wait reflects fleet congestion, lane backlog/cadence and arrival timing as much as lane choice — a fleet-wide queue surge or a shared dispatch stall hits every lane alike; per-lane slot targets, cadence and current load are the attributable residue), whether live routing has any admission-latency signal at all today (weight-proposals and the tune report carry per-cohort queue_wait means as advisory context only — nothing routes on them; the market's lane_view latency_s figure is a different recorded read), or whether the fast lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded queue-wait mean; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_QUEUE_WAIT}`;
  }
  if (cell.policy === NONZERO_EXIT_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the cleaner-exit lane: the nonzero-exit-rate policy ranks each eligible lane by the recorded non-clean-exit rate over its exit-recorded cohort outcomes in the request's (repo, work_class) — exit_code!==0 over the outcomes whose standing finish row recorded an exit status, the same coverage rule and closed nonzero/timeout/signal class derivation exit-code-outcomes.ts folds — and disagrees when an evidenced lane strictly undercut the live lane's recorded non-clean exits. This is the run-health signal merge rate, launch churn, provider walls and CI cleanliness structurally cannot see: a job whose finish reported a non-zero exit — agent or script error, the 124 max-runtime kill, a signal death — and then retried, recovered or merged anyway reads a clean held merge everywhere else — while on the finishes that produced a diff the raw exit status is the ONLY recorded run verdict (empty_class and failure_class populate only on empty finishes or classified deaths) — and this measures the exits themselves, the same per-class tallies exit-code-outcomes.ts publishes over the retained window. Check whether the exit evidence is real (exit_known/nonzero_exit_rate tallies per lane — the finish receipts surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the rate to mean anything, a dispatcher dialect that stopped stamping exit_code on finish rows), whether the exits are lane-attributable at all (a lane whose runs die on a saturated host, a provider outage or shared launch infrastructure reads non-clean exits no routing choice removes; per-lane launcher, model and job-mix differences are the attributable residue; a fleet-wide outage hits every lane alike), whether live routing has any run-health signal at all today (the exit-code fold and the weight fold's unknown_nonzero_exit count are fleet-level rollups, not route-decision evidence — nothing ranks lanes on their recorded exit incidence), or whether the clean lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded non-clean-exit rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_NONZERO_EXIT_RATE}`;
  }
  if (cell.policy === REVERT_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the more durable lane: the revert-rate policy ranks each eligible lane by the recorded merge-revert rate over its merged cohort outcomes in the request's (repo, work_class) — reverted===true over the outcomes whose merge verdict resolved to a held-or-reverted merge (merged===true, the only state that reached main), the same merged-cohort gate weight-proposals applies to its own reverted_n tally — and disagrees when an evidenced lane strictly undercut the live lane's recorded merge reverts. This is the merge-durability signal failure rate cannot isolate: classifyOutcome folds a reverted merge into 'failure' beside never-merged closures, CI reds and classified deaths, so a lane whose merges specifically do not hold reads the same failure_rate as one whose work never reached main — while here only the shipped-then-undone share of the merged cohort counts, the severest outcome the fleet records (work that landed on main and then had to be undone). outcome-learning already names the same recurrence a 'revert' improvement pattern and weight-proposals tallies reverted_n as advisory context; nothing routes on either. Check whether the revert evidence is real (revert_known/revert_rate tallies per lane — the merge and revert verdicts surviving in the retained jobs.jsonl tail, a merged cohort large enough for the rate to mean anything, a dispatcher or authority-ledger dialect that stopped recording merge or revert evidence), whether the reverts are lane-attributable at all (a lane whose merges break main on a fast-moving repo, or whose prompt produces work that only fails post-merge, reads reverts no routing choice removes; per-lane model, prompt and job-mix differences are the attributable residue; a repo-wide revert wave hits every lane alike), whether live routing has any merge-durability signal at all today (the outcome fold's reverted flag and the weight fold's reverted_n count feed advisory tallies only — nothing ranks lanes on their recorded revert incidence), or whether the durable lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded merge-revert rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_REVERT_RATE}`;
  }
  if (cell.policy === PUBLISH_YIELD_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the higher-yield lane: the publish-yield policy ranks each eligible lane by the recorded publish-station yield over its publish-evidenced cohort outcomes in the request's (repo, work_class) — publish_class==='pr' over the outcomes whose standing publish row recorded a bounded class, the same per-class tally publish-outcomes.ts folds — and disagrees when an evidenced lane strictly out-yielded the live lane's recorded publish verdicts. This is the station-side productivity signal merge rate, empty finishes, exit health and CI cleanliness structurally cannot see: a job that finishes with a diff, exits clean, produces no empty verdict and still ends denied, archived, secret-shape-aborted or unclassified at publish never becomes a pull request — every merge-conditioned policy reads it 'unknown' and every run-health policy reads it clean — while this rate counts the disposition the station actually recorded, the same publish_classes block the tune cohort and weight-proposals' unknown-cohort tallies already publish as advisory context. Check whether the publish evidence is real (publish_known/publish_yield tallies per lane — the reap-one.sh RESULT-line fold's publish receipts surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the rate to mean anything, a dispatcher dialect that stopped writing publish rows or renamed the class vocabulary), whether the yield is lane-attributable at all (publish refusals can trace to gate strictness, fleet-side retirement waves or job-mix differences that hit every lane alike — per-lane prompt and model quality are the attributable residue; the 'pr' class records the station opened the PR, not that it merged), whether live routing has any station-yield signal at all today (weight-proposals and the tune report carry the publish-class tallies as unresolved-cohort explanation only — nothing ranks lanes on their recorded publish yield), or whether the high-yield lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded publish-station yield; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_PUBLISH_YIELD}`;
  }
  if (cell.policy === EMPTY_STARVATION_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-starvation lane: the empty-starvation-rate policy ranks each eligible lane by the recorded capacity-starvation share of tagged empty finishes over its tag-evidenced cohort outcomes in the request's (repo, work_class) — empty_tag==='pool_cap' over the outcomes whose job carried a recorded empty-job WHY tag, the same per-tag evidence empty-tag-outcomes.ts folds — and disagrees when an evidenced lane strictly undercut the live lane's recorded starvation share. This is the WHY dimension empty-finish-rate and empty-error-rate cannot isolate: those policies score every recorded empty finish (or every error-class one) alike while this measures only the empties the lane's own capacity state produced — a model limit or quota wall, or the lane's own hold — versus the benign already_done/no_change_needed no-ops, the work-and-environment blocked causes and the classifier's unknown bucket that share the same tagged-empty denominator, the same empty_tags block the tune cohort and weight-proposals' unknown-cohort tallies already publish as advisory context. Check whether the tag evidence is real (empty_starvation_known/empty_starvation_rate tallies per lane — the job.empty-tag.v1 receipts surviving in the retained empty-tags.jsonl tail, a work_class cohort large enough for the rate to mean anything, an empty-tag-sync pass or dispatcher dialect that stopped writing tags or renamed the vocabulary), whether the starvation is lane-attributable at all (a lane whose runs die on a fleet-wide quota squeeze or a shared provider outage reads starvation no routing choice removes; per-lane model, quota-pool and account differences are the attributable residue; a fleet-wide throttle hits every lane alike), whether live routing has any empty-cause signal at all today (weight-proposals and the tune report carry the same per-cohort empty-tag tallies as advisory context only — nothing routes on them; provider-wall-rate and pool-throttle-rate measure the same capacity pressure at hold-detection and scan-detection time, earlier and broader than the finished-run verdict this counts), or whether the clean lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded starvation share; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_EMPTY_STARVATION}`;
  }
  if (cell.policy === POOL_PCT_PER_MERGE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-burn lane: the pool-pct-per-merge policy ranks each eligible lane by the mean recorded pool_pct_used over its held merges in the request's (repo, work_class) cohort — the subscription-pool percentage points the job's reward-signal row recorded consumed across its dispatch window (cost.pctUsedDelta), under the same held-merge conditioning tokens-per-merge applies — and disagrees when an evidenced lane strictly undercut the live lane's recorded pool burn per merge. This is the subscription-quota cost signal the other efficiency policies cannot see: subscription lanes record no cost_usd, acus covers only the Devin lane's ACU spend, and tokens_total measures consumption rather than quota-window burn, while this figure is the pool-level percentage the seat actually spent — the same pool_pct_used_mean the tune cohort and weight-proposals already publish per cohort as advisory context. Check whether the pool evidence is real (pool_pct_known/pool_pct_per_merged tallies per lane — reward-signals.jsonl rows carrying cost.pctUsedDelta and usage readings that resolve the pool window, a work_class cohort large enough for the mean to mean anything, a shared pool whose concurrent jobs inflate every lane's window delta alike), whether the burn is lane-attributable at all (pool-level attribution is not per-job metering — a lane that ran more jobs inside the same pool window reads higher burn no matter its per-merge efficiency, so per-lane model, quota-pool and account differences are the attributable residue and a fleet-wide quota squeeze hits every lane alike), whether live routing has any subscription-cost signal at all today (weight-proposals and the tune report carry the same per-cohort pool_pct_used_mean as advisory context only — nothing routes on it), or whether the low-burn lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded per-merge pool burn; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_POOL_PCT}`;
  }
  if (cell.policy === PUBLISH_WAIT_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-wait lane: the publish-wait policy ranks each eligible lane by the mean recorded publish_wait_s over its cohort outcomes in the request's (repo, work_class) — the finish → publish boundary pair (exactly one finish stamp and one publish stamp across the retained rows, the publish not preceding the finish) the outcome fold derives once per job — and disagrees when an evidenced lane strictly undercut the live lane's recorded finish-to-station latency. This is the publish-station wait signal merge rate, launch churn, wall time, queue admission and publish yield structurally cannot see: a job that finished clean, merged first-pass and still sat hours at the station before its PR opened reads a healthy held merge everywhere else — and for an outside contributor's PR this wait sits between a finished run and the reviewable pull request, the latency a contributor actually feels before CI even starts — while this measures the waits themselves, the same publish_wait_s the outcome fold joins per job, phase-times-outcomes.ts bands per (phase, duration) cell, and the tune cohort's phase_times block publishes as advisory context. Check whether the wait evidence is real (publish_wait_known/publish_wait_s_mean tallies per lane — the finish and publish boundary stamps surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the mean to mean anything, a dispatcher dialect that stopped stamping the boundary events the pair derives from), whether the waits are lane-attributable at all (publish wait reflects station congestion, per-lane publish volume and station cadence as much as lane choice — a fleet-wide station backlog hits every lane alike; per-lane publish rates and station scheduling are the attributable residue), whether live routing has any station-latency signal at all today (weight-proposals and the tune report carry per-cohort publish_wait means as advisory context only — nothing routes on them; queue-wait measures the pre-run admission side of the same lifecycle), or whether the fast lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded finish-to-station latency; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_PUBLISH_WAIT}`;
  }
  if (cell.policy === DIFF_SIZE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the smaller-diff lane: the diff-size policy ranks each eligible lane by the mean recorded diff_lines over its cohort outcomes in the request's (repo, work_class) — the finish row's job_diff_metrics additions-plus-deletions total for the job's final tracked tree against its launch base (tracked diff paths union untracked files, BRIDGE_NOTES.md excluded), kept newest-explicit-wins — and disagrees when an evidenced lane strictly undercut the live lane's recorded mean diff size. This is the output-economy signal merge rate, launch churn, wall time, the queue/publish wait family, CI cleanliness and the token/cost burn structurally cannot see: two lanes can post identical merge rates while one routinely ships several times the diff for the same class of work — the review burden, CI runtime, conflict surface and revert risk that size carries surface only as downstream latency and friction everywhere else — while this measures the recorded sizes themselves, the same diff_lines/diff_files pair the outcome fold joins per job, diff-size-outcomes.ts bands per size cell, and the tune cohort's diff_lines_mean/diff_files_mean publish as advisory context. Check whether the size evidence is real (diff_lines_known/diff_lines_mean tallies per lane — finish rows carrying job_diff_metrics surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the mean to mean anything, jobs whose untracked files left the line total unmeasurable honestly shrinking the denominator rather than a guessed size), whether the size gap is lane-attributable at all (diff size reflects the task's scope as much as the lane's discipline — a work_class cohort's task mix is uncontrolled, so a lane that drew systematically larger tasks reads larger diffs no matter its craft, and a fleet-wide shift toward bigger jobs hits every lane alike; per-lane scope discipline and model verbosity are the attributable residue), whether live routing has any diff-size signal at all today (weight-proposals and the tune report carry the same per-cohort diff means as advisory context only — nothing routes on them; the tier-scaled scope budgets in docs/QUEUE.md bound what a job may touch but never feed lane choice), or whether the small-diff lane's record comes from under-scoped work the merge and CI signals already penalize. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded per-cohort diff size; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_DIFF_SIZE}`;
  }
  if (cell.policy === SESSION_HANDOFF_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-handoff lane: the session-handoff-rate policy ranks each eligible lane by the recorded session-handoff advisory rate over its wall-check-evidenced cohort outcomes in the request's (repo, work_class) — outcomes carrying a standing session_handoff_advisory (handoff_trigger in the producer's closed rate-limit/quota-exhausted vocabulary) over the outcomes whose retained window proves at least one advisory channel was live (a surviving claim or batch_claim receipt, the advisory itself, or a joined market view — the work_market.choose evaluation whose per-tick zero-quota check the advisory reports) — and disagrees when an evidenced lane strictly undercut the live lane's recorded handoff rate. This is the provider-wall signal merge rate, launch churn, the autobackoff hold receipts and the scan-time pool throttle structurally cannot fully see: a walled run that recovered and merged reads a clean held merge everywhere else, a usage-limit wall whose attempt still produced work earns no hold receipt at all, and the quota-exhausted verdict lands on pending jobs that never launched — invisible to every run-conditioned policy — while this rate counts the advisories themselves, the same session-failover.v1 rows dispatchd writes through metric() and market_metric() and the outcome fold joins as handoff_trigger/handoff_lane/handoff_target. Check whether the handoff evidence is real (handoff_known/handoff_rate tallies per lane — the claim, route_decision and advisory rows surviving in the retained jobs.jsonl and work-market.jsonl tails, a work_class cohort large enough for the rate to mean anything, a dispatcher dialect that stopped writing session_handoff_advisory rows or renamed the trigger vocabulary), whether the walls are lane-attributable at all (the advisory names the lane that walled, which can differ from the outcome's standing lane after a market move; per-lane model, quota-pool and account differences are the attributable residue; a fleet-wide quota squeeze or provider outage hits every lane alike), whether live routing has any session-handoff signal at all today (the dispatcher's own autobackoff holds react to confirmed walls per event and the market's per-tick quota check reroutes pending work reactively — nothing ranks lanes on their recorded advisory incidence as route-decision evidence), or whether the clean lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded session-handoff rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_SESSION_HANDOFF}`;
  }
  if (cell.policy === LAUNCH_GIVE_UP_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-give-up lane: the launch-give-up-rate policy ranks each eligible lane by the recorded launch give-up share over its severity-resolved launch-attempt cohort outcomes in the request's (repo, work_class) — launch_fail_action==='give_up' outcomes over the outcomes whose standing launch_failed receipt recorded a give_up or retry verdict plus the claimed outcomes whose receipt recorded no launch failure at all — and disagrees when an evidenced lane strictly undercut the live lane's recorded launch give-ups. This is the unrecoverable-churn slice launch-failure-rate cannot isolate: that policy scores every classified launch_failed receipt alike — a first-launch retryable death that recovered and merged reads the same failure there as a launch the bounded retry budget abandoned — while failure_class joins only the give_up deaths that never resolved, and here the give_up share of the attempts themselves is measured, the same launch_fail_action tally weight-proposals publishes per cohort as unresolved-reason diagnostics. Check whether the give-up evidence is real (launch_giveup_known/launch_giveup_rate tallies per lane — the claim and launch_failed receipts surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the rate to mean anything, a dispatcher dialect that stopped stamping the action verdict or renamed the give_up/retry vocabulary), whether the give-ups are lane-attributable at all (a lane whose launches die on a saturated host, a provider outage or shared launch infrastructure reads give-ups no routing choice removes; per-lane launcher, model and precheck-path differences are the attributable residue; a fleet-wide launch outage hits every lane alike), whether live routing has any launch-severity signal at all today (weight-proposals and the tune report carry the same per-cohort launch_fail_* tallies as advisory context only — nothing routes on them; the dispatcher's own autobackoff lane holds react to provider walls reactively per event, not to the give_up share), or whether the clean lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded launch give-up share; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_LAUNCH_GIVE_UP}`;
  }
  if (cell.policy === BREAK_MASTER_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-breakage lane: the break-master-rate policy ranks each eligible lane by the recorded default-branch breakage rate over its merged cohort outcomes in the request's (repo, work_class) — red_master-carrying outcomes over the outcomes whose merge verdict resolved to a held-or-reverted merge (merged===true, the only state that reached main), the same merged-cohort gate revert-rate applies so the two durability rates share a denominator — and disagrees when an evidenced lane strictly undercut the live lane's recorded breakage. This is the post-merge failure mode revert-rate cannot see: a merge that observably broke the default branch and was then fixed forward — no revert recorded — reads a clean held merge on every merge-conditioned tally, while the red-master incident journal (metrics/red-master.jsonl) still recorded the culprit PR and the outcome fold joins it as o.red_master; merge-bisect's own backlog and the skill-nudge brokeMaster mark already treat the same recorded culprit as the fleet's breakage verdict, and tune.ts's red_master block plus weight-proposals' red_master_known tally publish it as advisory context — nothing routes on it. Check whether the breakage evidence is real (break_master_known/break_master_rate tallies per lane — the merge verdicts and red-master culprit joins surviving in the retained jobs.jsonl and red-master.jsonl tails, a merged cohort large enough for the rate to mean anything, a merge pipeline that stopped recording incidents or an outcome fold whose standing-PR claim stopped resolving), whether the breakage is lane-attributable at all (a lane whose merges break main on a fast-moving repo, or whose prompt produces work that only fails post-merge, reads breakage no routing choice removes; per-lane model, prompt and job-mix differences are the attributable residue; a repo-wide breakage wave hits every lane alike; the journal records only detected incidents so a dark tail reads recorded-clean, never proven-clean — the outcome read's red_master_state reports the ledger's own health), whether live routing has any merge-durability signal at all today (the outcome fold's red_master field and the weight fold's red_master_* tallies feed advisory context only — nothing ranks lanes on their recorded breakage share), or whether the clean lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded breakage rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_BREAK_MASTER}`;
  }
  if (cell.policy === CI_WALL_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-CI-wall lane: the ci-wall policy ranks each eligible lane by the mean recorded ci_wall_s over its cohort outcomes in the request's (repo, work_class) — the jobs-ledger ci_start → ci_complete boundary pair (or the reward-signal row's ciWallMs fallback) the outcome fold derives once per job — and disagrees when an evidenced lane strictly undercut the live lane's recorded mean CI wall. This is the check-phase latency the end-to-end figures cannot isolate: queue-wait measures the admission wait before the run, wall-time-per-merge the job's own run, publish-wait the finish→publish station wait, and merge-latency's ttm_s carries the CI wall inside the whole submit-to-merge figure — while here the PR's own check runtime is measured directly; tune.ts's cohort reports and weight-proposals' ci_wall_s tally already publish the same evidence as advisory context — nothing routes on it. The wall is recorded on the job's standing pull request when its check boundaries resolve, regardless of merge outcome — a PR whose checks ran long and then failed still burned the wall the merge verdict cannot see — so every member outcome carrying a recorded ci_wall_s counts, held merges, resolved failures and in-flight claims alike. Check whether the CI-wall evidence is real (ci_wall_known/ci_wall_s_mean tallies per lane — the boundary stamps surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the mean to mean anything, ambiguous repeated pairs the fold honestly drops shrinking the denominator rather than guessing), whether the wall is lane-attributable at all (the wall reflects the PR's check cost — diff size, test selection, required-check count — and repo CI health as much as lane choice; per-lane model, prompt and job-mix differences are the attributable residue; a repo-wide CI slowdown or runner-queue surge hits every lane alike; a job that never reached a recorded check boundary contributes nothing, never a guessed zero), whether live routing has any CI-latency signal at all today (the outcome fold's ci_wall_s field and the weight fold's ci_wall_* tallies feed advisory context only — nothing ranks lanes on their recorded check runtime), or whether the fast lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded CI wall; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_CI_WALL}`;
  }
  if (cell.policy === BATCH_RETRY_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-requeue lane: the batch-retry-rate policy ranks each eligible lane by the recorded batch-member requeue share over its cohort outcomes in the request's (repo, work_class) — the batcher.RETRY words (failed/deferred/unreported) over every outcome carrying a recorded task_outcome word, the jobs-ledger task_outcome event row's outcome field in dispatchd's closed batcher.OUTCOMES vocabulary the outcome fold validates once per job — and disagrees when an evidenced lane strictly undercut the live lane's recorded requeues. This is the batched-work non-delivery signal merge rate, launch churn and the wait family structurally cannot see: a member session that reported done whose publish later failed reads a clean outcome everywhere else, while its batch siblings that reported failed, deferred or unreported burned a full session each and returned to the queue — the same words batch-area-outcomes and batch-cohort-backlog already fold as advisory context; nothing routes on them per lane. Only batch members carry task_outcome — solo jobs record no word and contribute nothing, so the rate is honestly absent on lanes whose retained cohort ran no evidenced batch members. Check whether the retry evidence is real (batch_retry_known/batch_retry_rate tallies per lane — the task_outcome rows surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the rate to mean anything, a batcher dialect that stopped writing the member session's end-of-session word or renamed the OUTCOMES vocabulary), whether the requeues are lane-attributable at all (a lane whose batch members die on a saturated host, a provider outage or shared batch infrastructure reads requeues no routing choice removes; per-lane model, prompt and batch-composition differences are the attributable residue; a repo-wide batch stall or dispatch outage hits every lane alike), whether live routing has any batch-session signal at all today (batch-area-outcomes and batch-cohort-backlog publish the same words as advisory context only — nothing ranks lanes on their recorded member requeue share), or whether the clean lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded batch-member requeue share; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_BATCH_RETRY}`;
  }
  if (cell.policy === NOOP_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-no-op lane: the noop-rate policy ranks each eligible lane by the recorded terminal no-op share over its cohort outcomes in the request's (repo, work_class) — the standing DONE-NOOP verdicts (already-merged, target_pr resolved, recut-already-merged, precheck retirement) the outcome fold keeps as \`noop\` over every outcome carrying a recorded verdict, true or false — and disagrees when an evidenced lane strictly undercut the live lane's recorded no-op share. This is the already-resolved-work signal every merge-conditioned and finish-conditioned policy structurally cannot see: a job whose target was already done resolves DONE-NOOP without publishable work — the fleet burned a slot on a redundant job — while its merge verdict reads the same held-or-failed share a productive finish does, and empty-finish-rate only sees the finishes that produced no diff at all; noop-outcomes.ts and weight-proposals' unknown_noop tallies already fold the same verdicts as advisory context — nothing routes on them per lane. Only verdict-carrying outcomes count — a job still in flight before its first finish, a pre-field row, or evidence that aged out of the retained tail contributes nothing, so the rate is honestly absent on lanes whose retained cohort recorded no standing verdict. Check whether the no-op evidence is real (noop_known/noop_rate tallies per lane — the DONE-NOOP rows and the launch-decision receipts that supersede them surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the rate to mean anything, an empty-family dialect that stopped writing the verdict or renamed its phase spellings), whether the no-ops are lane-attributable at all (a lane whose cohort keeps drawing already-resolved targets — stale queue rows, superseded recuts, restock-retired prechecks — reads no-ops no routing choice removes; per-lane model, prompt and job-assignment differences are the attributable residue; a repo-wide stale-queue episode or retirement wave hits every lane alike), whether live routing has any already-resolved-work signal at all today (the outcome fold's noop fields and the weight fold's unknown_noop tallies feed advisory context only — nothing ranks lanes on their recorded terminal no-op share), or whether the clean lane's record comes from fresher jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded terminal no-op share; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_NOOP}`;
  }
  if (cell.policy === COST_PER_MERGE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the cheaper-merge lane: the cost-per-merge policy ranks each eligible lane by the mean recorded cost_usd over its held merges in the request's (repo, work_class) cohort — the billed USD spend per delivered merge, the same figure tune.ts's cohort publishes as cost_per_merged_usd and the fleet's cost_per_merged_pr metric headlines — and disagrees when an evidenced lane strictly undercut the live lane's recorded merge cost. This is the money-cost signal tokens-per-merge and pool-pct-per-merge cannot answer: tokens and percentage points are different units that never sum or average with USD, and acus covers only the Devin lane's ACU spend — cost_usd is the one recorded billed figure metered lanes and explicit cost rows both populate, joined from api-spend.jsonl where the finish rows carry none. Check whether the cost evidence is real (cost_known/cost_per_merged tallies per lane — explicit cost fields on jobs rows and api-spend.jsonl rows naming the job surviving in the retained tails, a work_class cohort large enough for the mean to mean anything, a spend ledger that stopped recording or whose job attribution broke so cost_usd went dark), whether the spend is lane-attributable at all (a lane whose cohort drew systematically larger or pricier tasks reads higher merge cost no matter its efficiency — a work_class cohort's task mix is uncontrolled; per-lane model, prompt and job-mix differences are the attributable residue; a repo-wide price change hits every lane alike), whether live routing has any billed-cost signal at all today (weight-proposals and the tune report carry the same per-cohort cost_per_merged_usd as advisory context only — nothing routes on it), or whether the cheap lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded per-merge billed cost; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_COST}`;
  }
  if (cell.policy === CACHE_WRITE_SHARE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-cache-write lane: the cache-write-share policy ranks each eligible lane by the mean recorded tokens_cache_write / tokens_total over its mix-evidenced cohort outcomes in the request's (repo, work_class) — the same per-outcome share tune.ts's cohort publishes as usage.token_cache_write_share_mean and the token-mix outcome fold reports per lane cell, gated by the producer's own validity rule (a complete non-negative breakdown against a positive tokens_total with cache_read + cache_write <= tokens_in) — and disagrees when an evidenced lane strictly undercut the live lane's recorded cache-write share. This is the premium-churn composition signal the sibling figures cannot isolate: tokens-per-merge counts total token volume, cost-per-merge reads only the lanes whose held merges recorded cost_usd, and a read-side share would score the cheap direction — while cache-write tokens carry the write premium, the most expensive token category on the metered lanes, so the share measures how much of a lane's recorded spend churns context writes rather than reusing reads, and a lane can post a high read share and a high write share alike. Check whether the mix evidence is real (cache_write_known/cache_write_share_mean tallies per lane — the full usage breakdown surviving on finish rows in the retained tail, a work_class cohort large enough for the mean to mean anything, a provider or dispatcher change that stopped reporting the cache_write component so the breakdown went partial), whether the share is lane-attributable at all (it reflects prompt-prefix reuse and lane cache behavior as much as lane choice — a lane whose jobs share long stable prefixes reads low writes for reasons no routing choice controls; per-lane model, prompt and job-mix differences are the attributable residue; a repo-wide prompt-shape change hits every lane alike; the mix is recorded before merge resolution so finished-then-failed jobs' churn counts too), whether live routing has any cache-composition signal at all today (the token-mix fold's per-lane shares and tune's cohort usage block feed advisory context only — nothing routes on them), or whether the light lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded cache-write share; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_CACHE_WRITE}`;
  }
  if (cell.policy === RECOVERY_RESPAWN_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-respawn lane: the recovery-respawn-rate policy ranks each eligible lane by the recorded claude recovery-respawn rate over its finish-evidenced cohort outcomes in the request's (repo, work_class) — spawned_recovery===true over the outcomes whose retained window recorded a finish verdict (exit_code or empty) or the claude_recovery spawn receipt itself — and disagrees when an evidenced lane strictly undercut the live lane's recorded respawn share. This is the attempt-churn signal the merge-conditioned and exit-conditioned policies cannot isolate: a job whose claude attempts produced the measured exit-1/empty pattern twice earns the dispatcher's -CR1 respawn, recorded on the outcome as spawned_recovery — a lane whose cohort keeps triggering that machinery is burning attempts on finishes that produced nothing, churn the merge verdict, the single standing exit_code and the empty rate each read only their own slice of. Check whether the respawn evidence is real (respawn_known/respawn_rate tallies per lane — the finish verdicts and claude_recovery receipts surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the rate to mean anything, a dispatcher dialect that stopped stamping exit_code/empty on finish rows or a claude_recoveries() scan that stopped writing the spawn receipt so the evidence went dark), whether the churn is lane-attributable at all (a lane whose claude attempts genuinely fail empty on this class reads respawns no routing choice removes; per-lane model, prompt and job-mix differences are the attributable residue; a repo-wide prompt-shape change that empties every lane's finishes hits them alike; the receipt is spawn-time evidence recorded regardless of merge resolution so respawned-then-merged jobs' churn counts too), whether live routing has any attempt-churn signal at all today (the outcome fold's spawned_recovery/recovery_parent fields feed this advisory tally only — nothing routes on them), or whether the clean lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded recovery-respawn rate; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_RECOVERY_RESPAWN}`;
  }
  if (cell.policy === LAUNCH_FOOTPRINT_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lighter-launch lane: the launch-footprint policy ranks each eligible lane by the mean recorded launch_peak_processes over its probe-evidenced cohort outcomes in the request's (repo, work_class) — the fleet.launch-cost.v1 first-minute ps sample's session-process peak that contrib/mac/launch_cost.py appends per launch attempt and the outcome fold joins as launch_cost_status/launch_peak_processes/launch_mean_cpu_pct/launch_peak_cpu_pct, the only per-attempt resource-cost evidence subscription lanes record since their finish rows carry no cost_usd — and disagrees when an evidenced lane strictly undercut the live lane's recorded launch footprint. This is the launch-weight signal the merge-, cost- and churn-conditioned policies cannot isolate: a lane whose launches spawn heavy first-minute process trees — agent harness, MCP servers, watchers, build steps — burns shared-host resources the merge verdict, the billed cost_usd and the launch-attempt tallies each read only their own slice of. Check whether the probe evidence is real (launch_proc_known/launch_proc_mean tallies per lane — the launch-cost.jsonl rows surviving in the retained tail and resolving launchIds to jobs, a work_class cohort large enough for the mean to mean anything, a probe that stopped running, stopped resolving launchIds or moved to a launch shape it never covered so the evidence went dark), whether the footprint is lane-attributable at all (it reflects the lane's launch shape — agent harness, MCP surface, model and task-mix differences — as much as lane choice; per-lane model and harness differences are the attributable residue; a repo-wide prompt-shape change that fattens every lane's first minute hits them alike; the figure is recorded at launch before merge resolution so heavy-then-failed jobs' footprint counts too), whether live routing has any launch-resource signal at all today (tune.ts's launch_probe block and weight-proposals' launch_peak_processes_mean publish the same per-cohort figures as advisory context only — nothing routes on them; launch-cost-backlog.ts treats storm-level peaks as fleet-health evidence, not route-decision evidence), or whether the light lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded per-cohort launch footprint; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_LAUNCH_PROC}`;
  }
  if (cell.policy === CPU_FOOTPRINT_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lighter-compute lane: the cpu-footprint policy ranks each eligible lane by the mean recorded launch_mean_cpu_pct over its probe-evidenced cohort outcomes in the request's (repo, work_class) — the fleet.launch-cost.v1 first-minute cpuPercentOneCore sample mean (percent of one core) that contrib/mac/launch_cost.py appends per launch attempt and the outcome fold joins as launch_cost_status/launch_peak_processes/launch_mean_cpu_pct/launch_peak_cpu_pct, the only per-attempt resource-cost evidence subscription lanes record since their finish rows carry no cost_usd — and disagrees when an evidenced lane strictly undercut the live lane's recorded launch CPU footprint. This is the compute-burn signal the merge-, cost-, churn- and process-footprint-conditioned policies cannot isolate: a lane whose launches sustain heavy first-minute CPU — agent harness compute, MCP servers, watchers, build steps — burns shared-host cycles the process count, the merge verdict, the billed cost_usd and the launch-attempt tallies each read only their own slice of. The ranking reads the sustained first-minute mean, not the single-sample launch_peak_cpu_pct maximum — a sustained burn is the stabler cohort signal and the more faithful footprint of how much CPU the launch actually consumes. Check whether the probe evidence is real (launch_cpu_known/launch_cpu_mean tallies per lane — the launch-cost.jsonl rows surviving in the retained tail and resolving launchIds to jobs, a work_class cohort large enough for the mean to mean anything, a probe that stopped running, stopped resolving launchIds or moved to a launch shape it never covered so the evidence went dark), whether the footprint is lane-attributable at all (it reflects the lane's launch shape — agent harness, MCP surface, model and task-mix differences — as much as lane choice; per-lane model and harness differences are the attributable residue; a repo-wide prompt-shape change that fattens every lane's first minute hits them alike; the figure is recorded at launch before merge resolution so compute-heavy-then-failed jobs' footprint counts too), whether live routing has any launch-compute signal at all today (tune.ts's launch_probe block and weight-proposals' launch_cpu_pct_mean/launch_cpu_pct_peak_mean publish the same per-cohort figures as advisory context only — nothing routes on them; launch-cost-backlog.ts treats storm-level CPU as fleet-health evidence, not route-decision evidence), or whether the light lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded per-cohort launch CPU footprint; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_CPU_FOOTPRINT}`;
  }
  if (cell.policy === MEMORY_HEADROOM_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the higher-headroom lane: the memory-headroom policy ranks each eligible lane by the mean recorded launch_mem_free_pct over its launch-evidenced cohort outcomes in the request's (repo, work_class) — the dispatching host's memory_pressure free percentage (bounded [0, 100]) that contrib/mac/dispatchd.py's mem() stamps on every \`launch\` receipt the tick's claim loop writes and the outcome fold joins under the newest-launch-stands rule — and disagrees when an evidenced lane strictly recorded more launch-time memory headroom than the live lane's. This is the dispatch-environment signal the merge-, cost-, churn- and footprint-conditioned policies cannot isolate: a job launched while the host was memory-pressured is a different bet than the same job launched into headroom, and until now that difference stopped at the ledger row — the launch-pressure backlog reads it only as a global pressured-vs-unpressured cohort contrast, never a per-lane route pick. Check whether the launch evidence is real (launch_mem_free_known/launch_mem_free_mean tallies per lane — the jobs.jsonl \`launch\` rows surviving in the retained tail and carrying measured mem() readings, a work_class cohort large enough for the mean to mean anything, a mem() probe that stopped measuring or a dispatcher dialect that stopped stamping host readings so the evidence went dark), whether the headroom is lane-attributable at all (it describes the dispatching host's posture at the tick each lane's last recorded launch ran — it reflects the lane's launch timing relative to fleet-wide pressure as much as lane choice; lanes whose work executes off the dispatching host keep null or record a posture that does not describe their executor; lanes that shared a tick's reading tie honestly; the figure is recorded at dispatch before merge resolution so pressured-then-merged jobs' posture counts too), whether live routing has any launch-environment signal at all today (the admission-control machinery — loadgate, the memory guard, lane holds, the work market's resource posture — reads host pressure LIVE to gate dispatch, but nothing replays the recorded per-cohort launch posture as route evidence; launch-pressure-backlog.ts treats severe-leg cohorts as fleet-health evidence, not route-decision evidence), or whether the headroom lane's record comes from luckier launch timing self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded per-cohort launch memory headroom; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_MEMORY_HEADROOM}`;
  }
  if (cell.policy === PASSK_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the higher-eval-score lane: the passk policy ranks each eligible lane by the mean recorded eval pass^k score over its score-evidenced cohort outcomes in the request's (repo, work_class) — the standing \`passk\` figure readRouterOutcomes joins onto every outcome through laneScoreLookup, the (lane, model) pair's passPowK from the latest eval.lane-scores.v1 projection that \`phm eval passk\` publishes ((passes/trials)^k over the eval's task trials) — and disagrees when an evidenced lane strictly recorded a higher mean eval score than the live lane's. This is the only policy whose evidence no fleet job produces: every sibling figure is realized by the jobs themselves (merges, CI verdicts, wall time, host posture), while this one asks whether the pair's eval-measured capability predicts which lane the cohort should prefer — the same passk_known/passk_mean tallies tune.ts and weight-proposals.ts already publish as advisory context, and the calibration passk-outcomes.ts bands for \`phm router outcomes\`; nothing routes on it. Check whether the eval-score evidence is real (passk_known/passk_mean tallies per lane — the eval.lane-scores.v1 projection publishing and staying healthy so every passk join resolves, a work_class cohort large enough for the mean to mean anything, an eval cadence whose scores are stale relative to the lanes' current models), whether the score is lane-attributable at all (it describes how the lane's recorded (lane, model) pairs scored on the LATEST projection — a newer eval re-scores the whole job history at once; lanes sharing a pair's score tie honestly; the score is a snapshot joined before merge resolution so a pair re-scored since a job ran carries the current score, never the score at dispatch; lanes whose models the eval never covered keep null rather than a guessed score), whether live routing has any eval-capability signal at all today (tune.ts's passk_known/passk_mean and weight-proposals' tallies are advisory context only — nothing routes on them), or whether the higher-scoring lane's record comes from easier eval tasks self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded per-cohort eval pass^k score; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_PASSK}`;
  }
  if (cell.policy === NODE_FAILURE_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-node-failure lane: the node-failure-rate policy ranks each eligible lane by the recorded node-runner failure share over its verdict-evidenced cohort outcomes in the request's (repo, work_class) — node_outcome==='failed' over the outcomes whose standing phm-node-runner.v1 finish row recorded a verdict, the producer's closed succeeded/fenced/failed vocabulary where only 'failed' (the pack errored or its result could not be staged) marks the failure share while 'fenced' lease-loss churn and 'succeeded' stay in the denominator — and disagrees when an evidenced lane strictly undercut the live lane's recorded node failures. This is the node-execution failure axis merge rate, launch churn, exit health, CI cleanliness and the empty family structurally cannot see: a job offloaded to the node pool whose pack errored reads a clean outcome everywhere else while this rate counts the verdict the runner recorded — the same node_verdicts/node_outcomes_known tallies tune.ts and weight-proposals.ts already publish as advisory context and node-outcomes.ts folds per machine for \`phm router outcomes\`; nothing routes on it per lane. Check whether the verdict evidence is real (node_known/node_failure_rate tallies per lane — the phm-node-runner.v1 finish rows surviving in the retained jobs.jsonl tail and resolving their jobId onto outcomes, a work_class cohort large enough for the share to mean anything, a runner that stopped appending finish rows or a vocabulary that grew beyond the closed three words so every join reads null), whether the failures are lane-attributable at all (node-attempted work can fail on shared pool infrastructure, pack defects and capacity fences that hit every lane alike — the figure is correlational cohort evidence describing how this lane's recorded offloaded cohort fared, not what lane choice caused; a lane whose node-offloaded subset is tiny or unrepresentative reads a rate the cohort cannot support), whether live routing has any node-execution signal at all today (tune.ts's node_verdicts and weight-proposals' node tallies are advisory context only — nothing ranks lanes on them), or whether the node pool itself is the thing to fix (a flaky pack, an under-provisioned fleet of contributor machines, a fencing policy that aborts healthy runs). If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded node-failure share; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_NODE_FAILURE}`;
  }
  if (cell.policy === SESSION_POOL_LEASE_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-lease-expiry lane: the session-pool-lease-rate policy ranks each eligible lane by the recorded session-pool lease-expiry share over its pool-evidenced cohort outcomes in the request's (repo, work_class) — session_pool_outcome==='lease-expiry' over the outcomes whose standing fleet.session-pool.v1 finish row recorded a verdict, the producer's closed completed/lease-expiry vocabulary where only 'lease-expiry' (the pool session stopped or failed with the task still in flight, so the work became routable again uncompleted) marks the failure share while 'completed' stays in the denominator — and disagrees when an evidenced lane strictly undercut the live lane's recorded lease expiries. This is the session-pool reliability axis merge rate, launch churn, node-runner verdict, exit health, CI cleanliness and the empty family structurally cannot see: a job offloaded to the session pool whose lease lapsed before finishing reads a clean or unresolved outcome everywhere else — the merge resolution describes whatever path eventually carried the work, launch receipts predate the offload, and the node-runner verdict describes the node pool's own execution, not the session pool's — while this rate counts the finish verdict the pool session recorded; the same unknown_session_pool_outcomes/unknown_session_pool_verdicts tallies weight-proposals.ts already publishes as advisory context in its unknown_unresolved diagnostics — nothing routes on it per lane. Check whether the verdict evidence is real (session_pool_known/session_pool_lease_rate tallies per lane — the fleet.session-pool.v1 finish rows surviving in the retained jobs.jsonl tail and resolving their jobId onto outcomes, a work_class cohort large enough for the share to mean anything, a pool that stopped appending finish rows or a vocabulary that grew beyond the closed two words so every join reads null), whether the expiries are lane-attributable at all (pooled sessions can expire on shared pool churn, capacity fences and session-lifetime limits that hit every lane alike — the figure is correlational cohort evidence describing how this lane's recorded session-pooled cohort fared, not what lane choice caused; a lane whose pooled subset is tiny or unrepresentative reads a rate the cohort cannot support), whether live routing has any session-pool signal at all today (weight-proposals' tallies are advisory context only — nothing ranks lanes on them), or whether the pool itself is the thing to fix (a lease timeout set too short for the work's real duration, a pool that recycles sessions mid-task, a capacity plan that starves pooled slots). If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded session-pool lease-expiry share; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_SESSION_POOL}`;
  }
  if (cell.policy === QUOTA_WALL_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-quota-wall lane: the quota-wall-rate policy ranks each eligible lane by the recorded quota-wall share over its run-evidenced cohort outcomes in the request's (repo, work_class) — pool_kind inside {credits_exhausted, usage_limit} over the outcomes whose retained window records the job ran (a surviving claim or batch_claim receipt, a provider-wall hold receipt, or a pool receipt itself), the same coverage pool-throttle-rate divides by — and disagrees when an evidenced lane strictly undercut the live lane's recorded quota-wall share. This is the quota-vs-transient split pool-throttle-rate structurally cannot make: that policy counts every detected throttle alike, while this rate isolates the CLS classes that are billing/usage allowance walls — they persist until the plan's allowance resets or is topped up — from transient provider congestion (model_capacity, rate_limit) that clears on retry or capacity release; the same pool_throttle_known/quota_wall_rate tallies the outcome fold already carries — nothing routes on the split per lane. Check whether the quota-wall evidence is real (pool_throttle_known/quota_wall_rate tallies per lane — the pool receipts surviving in the retained jobs.jsonl tail and resolving their jobId onto outcomes, a work_class cohort large enough for the share to mean anything, a dispatcher dialect that stopped stamping pool_kind or grew the vocabulary beyond the closed four classes so every join reads null), whether the walls are lane-attributable at all (quota walls reflect the seat's plan and a fleet-wide allowance squeeze hits every lane alike — the figure is correlational cohort evidence describing how this lane's recorded run-evidenced cohort fared, not what lane choice caused; a lane whose run-evidenced subset is tiny or unrepresentative reads a rate the cohort cannot support), whether live routing has any quota-wall signal at all today (the pool receipts feed pool-throttle-rate's blended throttle count only — nothing ranks lanes on the quota class split), or whether the allowance itself is the thing to fix (a plan tier too small for the lane's dispatch share, a top-up cadence that lets walls recur mid-window, a scheduler that keeps dispatching into an exhausted allowance). If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded quota-wall share; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_QUOTA_WALL}`;
  }
  if (cell.policy === MODELED_COST_PER_MERGE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the cheaper-modeled-merge lane: the modeled-cost-per-merge policy ranks each eligible lane by the mean recorded modeled_cost_usd over its held merges in the request's (repo, work_class) cohort — the modeled USD spend per delivered merge, the figure the job-cost-model ledger sums per job from the finish rows' recorded token usage at the model's list price or plan-window share — and disagrees when an evidenced lane strictly undercut the live lane's recorded modeled merge cost. This is the modeled-cost signal cost-per-merge structurally cannot answer for subscription lanes: cost_usd is the billed figure metered lanes and explicit cost rows populate while subscription finish rows carry no billed cost — acus covers only the Devin lane's ACU spend, and pool_pct_used is a percentage point of plan allowance, a different unit that never sums or averages with USD. modeled_cost_usd is the ops-side cost projection's own estimate for exactly those lanes — a modeled estimate, never a billed figure, and a different unit than cost_usd that never compares across it: the two policies rank disjoint evidence populations, and this one never reads the metered lane's real-spend rows (the ledger contributes nothing for them by contract). Check whether the modeled-cost evidence is real (modeled_cost_known/modeled_cost_per_merged tallies per lane — the job-cost-model ledger rows surviving in the retained tail and resolving their jobId onto held-merge outcomes, a work_class cohort large enough for the mean to mean anything, a price book or plan-window input that stopped resolving so modeled values went dark), whether the spend is lane-attributable at all (a lane whose cohort drew systematically larger or pricier tasks reads higher modeled merge cost no matter its efficiency — a work_class cohort's task mix is uncontrolled; per-lane model, prompt and job-mix differences are the attributable residue; a repo-wide price change hits every lane alike), whether live routing has any modeled-cost signal at all today (weight-proposals and the tune report carry the same per-cohort modeled-cost context as advisory only — nothing routes on it), or whether the cheap lane's record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded per-merge modeled cost; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_MODELED_COST}`;
  }
  if (cell.policy === REVIEW_DEFECT_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-defect lane: the review-defect-rate policy ranks each eligible lane by the recorded defect-citing reject share over its judged, reason-evidenced cohort outcomes in the request's (repo, work_class) — rejects whose standing cross-model review cited at least one substantive defect code (incorrect-logic, weakens-tests, weakens-security, unsafe-side-effects, suspicious-instructions) over the approves plus the rejects whose reason list was recorded — and disagrees when an evidenced lane strictly undercut the live lane's recorded defect share. This is the reject-severity split review-acceptance structurally cannot make: that policy counts every reject alike, so a lane whose rejects all ask for more coverage or tighter scope reads the same as a lane whose rejects keep finding broken logic or weakened security, while this rate isolates the findings that mean the change itself is wrong or dangerous. The tally runs under the same approve/reject coverage review_known applies — held merges, resolved failures and in-flight claims alike — while a reject whose review recorded no usable reason list has unknown defect severity and contributes nothing, never a guessed clean finding. Check whether the review-reason evidence is real (review_defect_known/review_defect_rate tallies per lane — the cross-review.jsonl review rows surviving in the retained tail and resolving their PR onto outcomes, a work_class cohort large enough for the share to mean anything, a reviewer that stopped appending reason codes or a vocabulary that grew beyond the closed twelve so every join reads null), whether the defects are lane-attributable at all (the figure is correlational cohort evidence describing how this lane's recorded judged cohort fared, not what lane choice caused — a lane whose cohort drew systematically trickier or more adversarial tasks reads a higher defect share no matter its quality, and per-lane model, prompt and task-mix differences are the attributable residue; a work_class cohort's task mix is uncontrolled), whether live routing has any review-severity signal at all today (cross-review-reason-outcomes.ts folds the same (verdict, reason) pairs per cohort for \`phm router outcomes\` as advisory context and review-acceptance ranks only the verdict, never the reason mix — nothing routes on the defect split per lane), or whether the cheap lane's clean record comes from easier jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded per-cohort defect-citing reject share; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_REVIEW_DEFECT}`;
  }
  if (cell.policy === SKIP_DECLINE_RATE_SHADOW_POLICY) {
    return `Investigate whether live routing should prefer the lower-starvation lane: the skip-decline-rate policy ranks each eligible lane by the recorded standing skip-gate decline share over its decline-evidenced cohort outcomes in the request's (repo, work_class) — skipped===true over the outcomes whose retained window recorded a decline verdict (skipped non-null: the standing decline itself or a recorded decline a later dispatch superseded) — and disagrees when an evidenced lane strictly undercut the live lane's recorded standing-decline share. This is the launch-churn signal the merge, finish, exit and wait tallies structurally cannot see: a job the empty gate or precheck declined and nothing ever dispatched again never ran — it resolves no merge verdict and no finish row, so every delivery-conditioned policy reads it as absence rather than waste — while a superseded decline did launch and reads like any other run. skip-decline-outcomes.ts already folds the same standing verdicts per reason over the retained window for \`phm router outcomes\`, and the empty-gate backlog turns recurring declines into queue items over the raw receipts — nothing routes on them per lane. Check whether the decline evidence is real (skip_decline_known/skip_decline_rate tallies per lane — the skipped_empty/precheck_skip receipts surviving in the retained jobs.jsonl tail, a work_class cohort large enough for the share to mean anything, a dispatcher or restock dialect that stopped writing decline receipts or a gate vocabulary that drifted so declines stopped folding), whether the declines are lane-attributable at all (the figure is correlational cohort evidence describing how this lane's recorded cohort fared at the gate, not what lane choice caused — a lane whose cohort draws systematically already-done or repeat work reads a higher standing-decline share no matter its quality, per-lane model, prompt and job-mix differences are the attributable residue, and a fleet-wide stale-queue episode hits every lane alike), or whether the clean lane's record comes from fresher jobs self-selected into its cohort. If the matched evidence favors the shadow pick under the promotion gate the shadow report applies, propose the smallest routing change that consumes the recorded standing-decline share; if the evidence does not justify promotion, document why where the next audit reads it. ${NO_CHANGE_SKIP_DECLINE}`;
  }
  return `Investigate why live routing does not already avoid these lanes for this class: the decision path lives in src/core/routing/ (decision*.ts, catalog and admission) and src/core/router/ (outcomes.ts joins, weight-proposals.ts advisory weights, shadow-policy.ts itself). Check whether the failing lanes' outcomes reach the live scorer for this task_class — work_class joins come from jobs.jsonl rows and work-market route_decision rows, lane eligibility and hysteresis may exclude the evidence, and weight-proposals stays advisory with no apply path. If the outcome evidence itself is wrong (misjoined jobs, a repo-match guard dropping rows, a work_class that never populates), fix the join; if the live scorer genuinely ignores available failure evidence, propose the smallest routing change the evidence supports. ${NO_CHANGE}`;
}

function shadowPrompt(cell: ShadowRouteCell): string {
  const repo = fieldText(cell.repo, MAX_NAME_CHARS);
  const taskClass = fieldText(cell.task_class, MAX_NAME_CHARS);
  const failureShare = pct(cell.failures, cell.resolved);
  const unresolvedNote = cell.unresolved > 0 ? `, with ${cell.unresolved} still unresolved` : '';
  const tally = `On the resolved subset the live lane is failing: ${cell.failures} of ${cell.resolved} resolved disagreed picks ended reverted or closed-unmerged (${failureShare}), against ${cell.goods} that merged${unresolvedNote}. The shadow pick's own outcome is counterfactual — it was never dispatched — so the evidence shows the live router's choice failing, not that the alternative would have won;`;
  const signal = cell.policy === TUNE_WEIGHTS_SHADOW_POLICY
    ? ` what it does show is that on these requests a recorded weight proposal strictly outranked the live lane's own weight evidence while live kept failing — the prospective verdict the tune-weights replay exists to measure.`
    : cell.policy === TOKENS_PER_MERGE_SHADOW_POLICY
      ? ` what it does show is that on these requests an eligible lane's held merges recorded strictly fewer tokens per merge than the live lane's in the same cohort while live kept failing — the prospective verdict the efficiency replay exists to measure.`
      : cell.policy === CI_FIRST_PASS_SHADOW_POLICY
        ? ` what it does show is that on these requests an eligible lane's recorded CI first-pass rate strictly beat the live lane's in the same cohort while live kept failing — the prospective verdict the ci-first-pass replay exists to measure.`
        : cell.policy === WALL_TIME_PER_MERGE_SHADOW_POLICY
          ? ` what it does show is that on these requests an eligible lane's held merges recorded a strictly lower mean wall_s than the live lane's in the same cohort while live kept failing — the prospective verdict the delivery-speed replay exists to measure.`
          : cell.policy === REVIEW_ACCEPTANCE_SHADOW_POLICY
            ? ` what it does show is that on these requests an eligible lane's recorded cross-model review accept rate strictly beat the live lane's in the same cohort while live kept failing — the prospective verdict the review-acceptance replay exists to measure.`
            : cell.policy === MERGE_LATENCY_SHADOW_POLICY
              ? ` what it does show is that on these requests an eligible lane's held merges recorded a strictly lower mean ttm_s than the live lane's in the same cohort while live kept failing — the prospective verdict the merge-latency replay exists to measure.`
              : cell.policy === EMPTY_FINISH_RATE_SHADOW_POLICY
                ? ` what it does show is that on these requests an eligible lane's cohort outcomes recorded a strictly lower empty-finish rate than the live lane's while live kept failing — the prospective verdict the empty-finish-rate replay exists to measure.`
                : cell.policy === MERGE_QUEUE_FRICTION_SHADOW_POLICY
                  ? ` what it does show is that on these requests an eligible lane's queue-observed cohort outcomes recorded a strictly lower merge-queue friction rate than the live lane's while live kept failing — the prospective verdict the merge-queue-friction replay exists to measure.`
                  : cell.policy === REVIEW_LOAD_SHADOW_POLICY
                    ? ` what it does show is that on these requests an eligible lane's findings-known cohort outcomes recorded a strictly lower mean Devin review-gate findings count than the live lane's while live kept failing — the prospective verdict the review-load replay exists to measure.`
                    : cell.policy === LAUNCH_FAILURE_RATE_SHADOW_POLICY
                      ? ` what it does show is that on these requests an eligible lane's dispatched cohort outcomes recorded a strictly lower launch-failure rate than the live lane's while live kept failing — the prospective verdict the launch-failure-rate replay exists to measure.`
                      : cell.policy === PROVIDER_WALL_RATE_SHADOW_POLICY
                        ? ` what it does show is that on these requests an eligible lane's run-evidenced cohort outcomes recorded a strictly lower provider-wall rate than the live lane's while live kept failing — the prospective verdict the provider-wall-rate replay exists to measure.`
                        : cell.policy === EMPTY_ERROR_RATE_SHADOW_POLICY
                          ? ` what it does show is that on these requests an eligible lane's classification-evidenced cohort outcomes recorded a strictly lower infra-error share of classified empty finishes than the live lane's while live kept failing — the prospective verdict the empty-error-rate replay exists to measure.`
                          : cell.policy === POOL_THROTTLE_RATE_SHADOW_POLICY
                            ? ` what it does show is that on these requests an eligible lane's run-evidenced cohort outcomes recorded a strictly lower slot-throttle rate than the live lane's while live kept failing — the prospective verdict the pool-throttle-rate replay exists to measure.`
                            : cell.policy === QUEUE_WAIT_SHADOW_POLICY
                              ? ` what it does show is that on these requests an eligible lane's cohort outcomes recorded a strictly lower mean queue_wait_s admission latency than the live lane's while live kept failing — the prospective verdict the queue-wait replay exists to measure.`
                              : cell.policy === NONZERO_EXIT_RATE_SHADOW_POLICY
                                ? ` what it does show is that on these requests an eligible lane's exit-recorded cohort outcomes recorded a strictly lower non-clean-exit rate than the live lane's while live kept failing — the prospective verdict the nonzero-exit-rate replay exists to measure.`
                                : cell.policy === REVERT_RATE_SHADOW_POLICY
                                  ? ` what it does show is that on these requests an eligible lane's merged cohort outcomes recorded a strictly lower merge-revert rate than the live lane's while live kept failing — the prospective verdict the revert-rate replay exists to measure.`
                                  : cell.policy === PUBLISH_YIELD_SHADOW_POLICY
                                    ? ` what it does show is that on these requests an eligible lane's publish-evidenced cohort outcomes recorded a strictly higher pr-class share at the publish station than the live lane's while live kept failing — the prospective verdict the publish-yield replay exists to measure.`
                                    : cell.policy === EMPTY_STARVATION_RATE_SHADOW_POLICY
                                      ? ` what it does show is that on these requests an eligible lane's tag-evidenced cohort outcomes recorded a strictly lower pool_cap share of tagged empty finishes than the live lane's while live kept failing — the prospective verdict the empty-starvation-rate replay exists to measure.`
                                      : cell.policy === POOL_PCT_PER_MERGE_SHADOW_POLICY
                                        ? ` what it does show is that on these requests an eligible lane's held merges recorded a strictly lower mean pool_pct_used subscription-pool burn per merge than the live lane's in the same cohort while live kept failing — the prospective verdict the pool-pct-per-merge replay exists to measure.`
                                        : cell.policy === PUBLISH_WAIT_SHADOW_POLICY
                                          ? ` what it does show is that on these requests an eligible lane's cohort outcomes recorded a strictly lower mean publish_wait_s finish-to-publish-station latency than the live lane's while live kept failing — the prospective verdict the publish-wait replay exists to measure.`
                                          : cell.policy === DIFF_SIZE_SHADOW_POLICY
                                            ? ` what it does show is that on these requests an eligible lane's cohort outcomes recorded a strictly lower mean diff_lines additions-plus-deletions total than the live lane's while live kept failing — the prospective verdict the diff-size replay exists to measure.`
                                            : cell.policy === SESSION_HANDOFF_RATE_SHADOW_POLICY
                                              ? ` what it does show is that on these requests an eligible lane's wall-check-evidenced cohort outcomes recorded a strictly lower session-handoff advisory rate than the live lane's while live kept failing — the prospective verdict the session-handoff-rate replay exists to measure.`
                                              : cell.policy === LAUNCH_GIVE_UP_RATE_SHADOW_POLICY
                                                ? ` what it does show is that on these requests an eligible lane's severity-resolved launch-attempt cohort outcomes recorded a strictly lower launch give-up share than the live lane's while live kept failing — the prospective verdict the launch-give-up-rate replay exists to measure.`
                                                : cell.policy === BREAK_MASTER_RATE_SHADOW_POLICY
                                                  ? ` what it does show is that on these requests an eligible lane's merged cohort outcomes recorded a strictly lower default-branch breakage share than the live lane's while live kept failing — the prospective verdict the break-master-rate replay exists to measure.`
                                                  : cell.policy === CI_WALL_SHADOW_POLICY
                                                    ? ` what it does show is that on these requests an eligible lane's cohort outcomes recorded a strictly lower mean CI wall seconds than the live lane's while live kept failing — the prospective verdict the ci-wall replay exists to measure.`
                                                    : cell.policy === BATCH_RETRY_RATE_SHADOW_POLICY
                                                      ? ` what it does show is that on these requests an eligible lane's word-evidenced cohort outcomes recorded a strictly lower batch-member requeue share than the live lane's while live kept failing — the prospective verdict the batch-retry-rate replay exists to measure.`
                                                      : cell.policy === NOOP_RATE_SHADOW_POLICY
                                                        ? ` what it does show is that on these requests an eligible lane's verdict-evidenced cohort outcomes recorded a strictly lower terminal no-op share than the live lane's while live kept failing — the prospective verdict the noop-rate replay exists to measure.`
                                                        : cell.policy === COST_PER_MERGE_SHADOW_POLICY
                                                          ? ` what it does show is that on these requests an eligible lane's held merges recorded a strictly lower mean cost_usd billed spend per merge than the live lane's in the same cohort while live kept failing — the prospective verdict the cost-per-merge replay exists to measure.`
                                                          : cell.policy === CACHE_WRITE_SHARE_SHADOW_POLICY
                                                            ? ` what it does show is that on these requests an eligible lane's mix-evidenced cohort outcomes recorded a strictly lower mean cache-write token share than the live lane's while live kept failing — the prospective verdict the cache-write-share replay exists to measure.`
                                                            : cell.policy === RECOVERY_RESPAWN_RATE_SHADOW_POLICY
                                                              ? ` what it does show is that on these requests an eligible lane's finish-evidenced cohort outcomes recorded a strictly lower claude recovery-respawn rate than the live lane's while live kept failing — the prospective verdict the recovery-respawn-rate replay exists to measure.`
                                                              : cell.policy === LAUNCH_FOOTPRINT_SHADOW_POLICY
                                                                ? ` what it does show is that on these requests an eligible lane's probe-evidenced cohort outcomes recorded a strictly lower mean first-minute peak process count than the live lane's while live kept failing — the prospective verdict the launch-footprint replay exists to measure.`
                                                                : cell.policy === CPU_FOOTPRINT_SHADOW_POLICY
                                                                  ? ` what it does show is that on these requests an eligible lane's probe-evidenced cohort outcomes recorded a strictly lower mean first-minute CPU percent of one core than the live lane's while live kept failing — the prospective verdict the cpu-footprint replay exists to measure.`
                                                                  : cell.policy === MEMORY_HEADROOM_SHADOW_POLICY
                                                                    ? ` what it does show is that on these requests an eligible lane's launch-evidenced cohort outcomes recorded a strictly higher mean launch-time host memory free percentage than the live lane's while live kept failing — the prospective verdict the memory-headroom replay exists to measure.`
                                                                    : cell.policy === PASSK_SHADOW_POLICY
                                                                      ? ` what it does show is that on these requests an eligible lane's score-evidenced cohort outcomes recorded a strictly higher mean eval pass^k score than the live lane's while live kept failing — the prospective verdict the passk replay exists to measure.`
                                                                      : cell.policy === NODE_FAILURE_RATE_SHADOW_POLICY
                                                                        ? ` what it does show is that on these requests an eligible lane's verdict-evidenced cohort outcomes recorded a strictly lower node-runner failure share than the live lane's while live kept failing — the prospective verdict the node-failure-rate replay exists to measure.`
                                                                        : cell.policy === SESSION_POOL_LEASE_RATE_SHADOW_POLICY
                                                                          ? ` what it does show is that on these requests an eligible lane's pool-evidenced cohort outcomes recorded a strictly lower session-pool lease-expiry share than the live lane's while live kept failing — the prospective verdict the session-pool-lease-rate replay exists to measure.`
                                                                          : cell.policy === QUOTA_WALL_RATE_SHADOW_POLICY
                                                                            ? ` what it does show is that on these requests an eligible lane's run-evidenced cohort outcomes recorded a strictly lower quota-wall share than the live lane's while live kept failing — the prospective verdict the quota-wall-rate replay exists to measure.`
                                                                            : cell.policy === MODELED_COST_PER_MERGE_SHADOW_POLICY
                                                                              ? ` what it does show is that on these requests an eligible lane's held merges recorded a strictly lower mean modeled_cost_usd modeled spend per merge than the live lane's in the same cohort while live kept failing — the prospective verdict the modeled-cost-per-merge replay exists to measure.`
                                                                              : cell.policy === REVIEW_DEFECT_RATE_SHADOW_POLICY
                                                                                ? ` what it does show is that on these requests an eligible lane's judged, reason-evidenced cohort outcomes recorded a strictly lower defect-citing reject share than the live lane's while live kept failing — the prospective verdict the review-defect-rate replay exists to measure.`
                                                                                : cell.policy === SKIP_DECLINE_RATE_SHADOW_POLICY
                                                                                  ? ` what it does show is that on these requests an eligible lane's decline-evidenced cohort outcomes recorded a strictly lower standing skip-gate decline share than the live lane's while live kept failing — the prospective verdict the skip-decline-rate replay exists to measure.`
                                                                                  : ` what it does show is that the live router keeps choosing lanes the per-(repo, work_class, lane) outcome evidence says fail, which is exactly the signal the shadow policy exists to surface.`;
  return [
    `Phantom's route shadow journal records recurring divergence between the live router and ${POLICY_PHRASE[cell.policy]} for ${repo}/${taskClass} (work_class ${cell.work_class ?? 'unknown'}) — ${cell.disagreements} supported disagreements inside the 7-day window ${cellDays(cell)}, where the shadow policy picked a different lane than the lane the live router actually chose and the job ran.`,
    '',
    `${tally}${signal}`,
    '',
    `First recorded ${cell.firstSeen ?? 'unknown'}, last ${cell.lastSeen ?? 'unknown'}.${boundNote(cell.lowerBound)}`,
    '',
    evidenceText(cell.policy),
    '',
    investigationText(cell),
  ].join('\n');
}

function shadowItem(cell: ShadowRouteCell, repo: string): CloudBacklogItem {
  // The class-failure-avoidance identity stays byte-identical to the
  // pre-policy one so items queued before per-policy folding keep their
  // ids; every other policy's identity carries the policy name and can
  // never collide with it.
  const identity = cell.policy === DEFAULT_SHADOW_POLICY
    ? (cell.work_class === null
      ? `${cell.repo}:${cell.task_class}`
      : JSON.stringify([cell.repo, cell.task_class, cell.work_class]))
    : JSON.stringify([cell.policy, cell.repo, cell.task_class, cell.work_class]);
  const title = cell.policy === DEFAULT_SHADOW_POLICY
    ? `Live router keeps failing on ${cell.repo}/${cell.task_class} (${cell.work_class ?? 'unknown work class'}) where shadow policy disagrees`
    : `Live router keeps failing on ${cell.repo}/${cell.task_class} (${cell.work_class ?? 'unknown work class'}) where the ${cell.policy} shadow policy disagrees`;
  return {
    id: `shadow-route-${sha(identity)}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: shadowPrompt(cell),
    area: 'route-shadow',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the route shadow journal's recurring adverse
 * divergence. Total: a missing journal, another repository, a quiet
 * journal (no cell past the disagreement/day bars — the outcome read
 * is skipped entirely) or any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function shadowRouteBacklogItems(opts: ShadowRouteItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence runsRoot() applies: an absolute ASHLR_RUNS_DIR wins,
    // then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? SHADOW_ROUTE_WINDOW_MS;
    const path = opts.journalPath ?? join(runsDir, SHADOW_POLICY_LEDGER_RELATIVE);
    const tail = await readLedgerTail(path, SHADOW_ROUTE_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldShadowJournal(tail.text, nowMs, windowMs);
    if (fold.cells.size === 0) return [];
    // Cheap gate before the heavy outcome read: at least one cell must
    // already be recurring on disagreements and days alone; the
    // resolved-failure bar is applied after the join.
    const recurring = [...fold.cells.values()]
      .some((c) => c.disagreements >= SHADOW_ROUTE_MIN_DISAGREEMENTS && c.days.size >= SHADOW_ROUTE_MIN_DAYS);
    if (!recurring) return [];
    const outcomesRead = await readRouterOutcomes({ runsDir });
    const outcomeMap = new Map<string, ShadowRouteOutcomeRef>(
      outcomesRead.outcomes.map((o) => [o.job_id, { merged: o.merged, reverted: o.reverted, repo: o.repo, work_class: o.work_class }]),
    );
    const cells = shadowRouteCells(fold, outcomeMap, tail.truncated);
    const limit = Math.max(1, Math.min(opts.limit ?? SHADOW_ROUTE_MAX_ITEMS, SHADOW_ROUTE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => shadowItem(cell, repo));
  } catch {
    return [];
  }
}
