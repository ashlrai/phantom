/**
 * Route shadow-policy journal evidence starvation → self-improvement
 * backlog item.
 *
 * `phm route shadow eval --record` (src/cli/route.ts) and the daemon's
 * route-shadow-eval-sync off-tick job both write
 * <runsDir>/metrics/route.shadow.jsonl: one advisory route.shadow.v1
 * record per evaluation through recordShadowPolicyDecision
 * (src/core/router/shadow-policy.ts) carrying the request's
 * repo/task_class/work_class/tier_hint, the eligible lane set, the live router's
 * pick, the class-failure-avoidance policy's pick, the support verdict
 * and the per-lane outcome stats it ranked on — always
 * dispatched:false, never touching live routing. The sync consumes
 * metrics/route.shadow-requests.jsonl — the route.shadow-request.v1
 * rows `phm route decide` appends per call, which is the verb
 * dispatchd's per-tick observe_typed_route samples on the first ready
 * queue row — so real traffic now feeds the journal without anyone
 * running the eval by hand. The journal exists to
 * accumulate the prospective matched evidence buildShadowPolicyReport's
 * promotion_gate requires before any live routing change
 * (requires_prospective_matched_evidence: true, automatic_escalation:
 * false — the gate is a statement of principle, not a threshold).
 *
 * Every sibling routing journal has an automatic producer: dispatchd's
 * per-tick observe_typed_route appends route.explain.v1 rows to
 * metrics/route.explain.jsonl whenever a ready queue row exists, and the
 * daemon's beside-dispatch shadows fill ~/.ashlr/routing/decisions.jsonl.
 * route.shadow.jsonl gained its automatic producer with the
 * request-capture/sync pair — but the chain has three links that can
 * each starve it: `route decide` must be sampled (typed routing
 * active), the request journal must accumulate rows, and the daemon's
 * selfImprove cadence must run the sync. shadow-route-backlog folds
 * the journal's recurring adverse divergence, but divergence needs
 * records first: a journal that starves yields no cells, so the dry
 * evidence channel itself never became work.
 *
 * routeShadowStarvationBacklogItems carries the supply side into
 * discoverBacklog: when the typed-route journal proves the fleet is
 * actively routing (observed decisions accumulating across a sustained
 * span, the newest inside the window) while the shadow journal's
 * supported records join to fewer than the recurring bar of resolved
 * outcomes — or never existed at all — the designed evidence channel
 * is starving relative to fleet routing pace and emits ONE fleet-level
 * item.
 *
 * The same fold also watches the per-policy direction the channel item
 * cannot see: every registered policy's records are tallied by support
 * verdict, and a non-default policy whose in-window records never reach
 * 'supported' — insufficient_support echoes the live pick and
 * no_candidates has none, so neither is promotion-gate evidence — is
 * starved by its own evidence requirements even while the shared
 * request→sync chain delivers on time. Those policies emit their own
 * items (shadowPolicyStarvation), the default policy excepted because
 * the channel item already owns its supply. The sufficiency feed
 * (shadow-policy-evidence-backlog) fires only once matched pairs reach
 * its bar and the divergence feed (shadow-route-backlog) needs
 * supported disagreements — a policy stuck at zero supported records is
 * invisible to both, which is exactly the gap this direction closes.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Both journals are read through bounded tails (the same
 *    8 MiB bound the shadow report itself uses for route.shadow.jsonl;
 *    readTypedDecisions' own bound for route.explain.jsonl). A missing
 *    shadow journal is evidence — the producer has never recorded —
 *    while an unreadable or non-file journal is unknown and yields no
 *    item, same as the sibling folds.
 *  - The witness must prove activity, not assume it: the typed digest
 *    counts only status:'observed' rows (unavailable rows are the
 *    typed-route-backlog's evidence, not proof of routing), requires a
 *    minimum count across a minimum time span, and requires the newest
 *    observed row inside the window — a fleet that routed last month
 *    and went quiet is not starving anything today.
 *  - Rows count only under the writer's contract: schema
 *    'route.shadow.v1', advisory true, dispatched false, a known
 *    shadow policy name, routeId-shaped repo/lanes/job, a support_status
 *    inside the writer's vocabulary and a parseable `at` inside the
 *    window plus the sibling folds' five-minute future skew.
 *  - Only 'supported' records are prospective shadow-policy evidence:
 *    insufficient_support echoes the live pick and no_candidates has
 *    no shadow pick, so neither can feed the promotion gate. Matched
 *    evidence counts a supported record whose job joins the canonical
 *    readRouterOutcomes projection under the report's own repo-match
 *    guard and resolves good or failure — unknown stays unknown, and
 *    when the outcome ledger itself is unreadable the join is
 *    unverifiable so no item emits rather than fabricating a zero.
 *    Supported records with job:null are structurally unjoinable and
 *    are counted separately — evals on synthetic requests can never
 *    produce matched evidence.
 *  - Fleet machinery only: the journals describe this install's
 *    routing, so the item emits only when the backlog target's
 *    repository name is 'phantom', the same last-segment rule the
 *    sibling fleet-evidence sources apply.
 *  - Truncation is stated, never hidden: when either bounded tail cuts
 *    older rows the prompt says the counts are lower bounds.
 *  - Dedup is downstream: the item id hashes a constant fleet-level
 *    identity — never the counts — so a refresh re-derives the same id
 *    and appendUserBacklogItems adds only what is new; a channel that
 *    recovers simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { routeIdSchema } from '../routing/decision-schema.js';
import { readLedgerTail, readRouterOutcomes } from '../router/outcomes.js';
import { readTypedDecisions } from '../router/typed-decisions.js';
import {
  DEFAULT_SHADOW_POLICY,
  isShadowPolicyName,
  SHADOW_POLICY_LEDGER_LIMIT,
  SHADOW_POLICY_LEDGER_RELATIVE,
  SHADOW_POLICY_RECORD_SCHEMA,
  type ShadowPolicyName,
} from '../router/shadow-policy.js';

/** Evidence window: the sibling fleet-evidence convention, in milliseconds because the shadow journal stamps ISO `at`. */
export const ROUTE_SHADOW_STARVATION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Bounded tail of the append-only journal — the same 8 MiB bound the shadow report reads. */
export const ROUTE_SHADOW_STARVATION_TAIL_BYTES = SHADOW_POLICY_LEDGER_LIMIT;
/** Future-skew allowance on shadow row timestamps, the sibling folds' convention. */
const ROUTE_SHADOW_STARVATION_FUTURE_SKEW_MS = 300_000;
/**
 * Resolved supported record↔outcome pairs the window must reach before
 * the evidence channel reads as supplied — the sibling fold's own
 * recurring bar, so "starved" means below recurring scale.
 */
export const ROUTE_SHADOW_MIN_MATCHED_EVIDENCE = 3;
/**
 * Witness bars on the typed-route journal: this many observed decisions
 * spanning at least this many seconds, the newest inside the window —
 * proof the fleet routes at pace while shadow evidence starves.
 */
export const ROUTE_SHADOW_WITNESS_MIN_OBSERVED = 10;
export const ROUTE_SHADOW_WITNESS_MIN_SPAN_S = 12 * 3_600;
/** The fleet's own repository label: journal evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/**
 * Per-policy support-starvation bars: a non-default policy needs this many
 * valid in-window records spread across this many distinct UTC days before
 * a zero-'supported' run reads as structural rather than a young policy's
 * first records, and the feed emits at most this many policy items so a
 * journal full of starved policies cannot flood discovery.
 */
export const ROUTE_SHADOW_POLICY_STARVATION_MIN_RECORDS = 10;
export const ROUTE_SHADOW_POLICY_STARVATION_MIN_DAYS = 3;
export const ROUTE_SHADOW_POLICY_STARVATION_MAX_ITEMS = 5;

export interface RouteShadowStarvationItemsOptions {
  /** Backlog target in owner/name form; the item emits only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/route.shadow.jsonl and metrics/route.explain.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in milliseconds (default ROUTE_SHADOW_STARVATION_WINDOW_MS). */
  windowMs?: number;
  /** Shadow journal override (default: <runsDir>/metrics/route.shadow.jsonl). */
  journalPath?: string;
  /** Clock anchoring the window and the witness freshness check (default: now). */
  now?: Date;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const SUPPORT_STATUSES: ReadonlySet<string> = new Set(['supported', 'insufficient_support', 'no_candidates']);

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Fold — one pass over the shadow journal tail, supply side
// ---------------------------------------------------------------------------

/** One supported record awaiting its outcome join. */
interface ShadowSupplyPending {
  /** The job id the record carries, or null — job-less evals can never join. */
  job: string | null;
  /** The record's repo — the report's repo-match guard applies per record. */
  repo: string;
}

/**
 * One registered policy's own supply tallies inside the window — every
 * valid in-window record counts here regardless of the default-policy
 * scope the feed's headline fields keep. `supported === 0` across the
 * record/day bars means the policy never formed an independent pick:
 * insufficient_support echoes the live lane and no_candidates has no
 * shadow lane, so neither is promotion-gate evidence — the policy is
 * structurally starved even while the shared request→sync channel
 * delivers its records on time.
 */
export interface ShadowPolicySupplyTally {
  records: number;
  supported: number;
  insufficientSupport: number;
  noCandidates: number;
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
}

export interface ShadowSupplyFold {
  /** Valid in-window shadow records (rows that passed the producer contract). */
  records: number;
  /** Retained-tail lines that failed JSON parse or the producer contract. */
  invalidRows: number;
  /** support_status 'supported' — the only status carrying a real shadow pick. */
  supported: number;
  /** support_status 'insufficient_support' — echoes the live pick, never evidence. */
  insufficientSupport: number;
  /** support_status 'no_candidates' — no shadow pick exists. */
  noCandidates: number;
  /** Supported records whose recomputed live_lane !== shadow_lane. */
  disagreedSupported: number;
  /** Supported records carrying a job id — joinable against the outcome projection. */
  supportedWithJob: number;
  /** Supported records with job === null — structurally unjoinable. */
  supportedNoJob: number;
  /** Every supported record's join key, in journal order. */
  pending: ShadowSupplyPending[];
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
  /**
   * Per-policy supply tallies over every valid in-window record — all
   * registered policies, including the default one. The headline fields
   * above stay scoped to DEFAULT_SHADOW_POLICY (the promotion channel
   * this feed's item describes); this map is the additive per-policy
   * view the support-starvation items read. Keyed by policy name.
   */
  byPolicy: Map<ShadowPolicyName, ShadowPolicySupplyTally>;
}

const emptyPolicyTally = (): ShadowPolicySupplyTally => ({
  records: 0, supported: 0, insufficientSupport: 0, noCandidates: 0,
  days: new Set(), firstMs: null, lastMs: null,
});

const emptySupplyFold = (): ShadowSupplyFold => ({
  records: 0, invalidRows: 0, supported: 0, insufficientSupport: 0, noCandidates: 0,
  disagreedSupported: 0, supportedWithJob: 0, supportedNoJob: 0, pending: [],
  days: new Set(), firstMs: null, lastMs: null, byPolicy: new Map(),
});

const isLane = (value: unknown): value is string => typeof value === 'string' && routeIdSchema.safeParse(value).success;

/**
 * Pure: fold one journal tail into supply metrics — how much
 * prospective class-failure-avoidance shadow-policy evidence the window
 * actually holds (the feed's documented scope; other registered
 * policies' valid rows are skipped uncountered). Rows
 * outside the window, malformed JSON, wrong schema/advisory/dispatched
 * envelope, unknown policy names, bad routeId shapes, unsupported
 * support_status values and unparseable `at` stamps are skipped;
 * disagreement is recomputed as live_lane !== shadow_lane exactly like
 * parseShadowRecord — the stored disagreed flag is never trusted.
 * Every valid record's support_status is counted; only 'supported'
 * records join `pending` because only they carry a pick the promotion
 * gate could score.
 */
export function foldShadowSupplyJournal(text: string, nowMs: number, windowMs: number): ShadowSupplyFold {
  const fold = emptySupplyFold();
  const since = nowMs - windowMs;
  const until = nowMs + ROUTE_SHADOW_STARVATION_FUTURE_SKEW_MS;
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
    // Every registered policy's own supply tallies accrue here, before the
    // default-policy scope below: a policy whose records never reach
    // 'supported' starves its own promotion channel even while the shared
    // request→sync chain delivers on time — the per-policy starvation
    // items read this map.
    const day = dayOf(atMs);
    let tally = fold.byPolicy.get(policy);
    if (tally === undefined) { tally = emptyPolicyTally(); fold.byPolicy.set(policy, tally); }
    tally.records += 1;
    if (support === 'supported') tally.supported += 1;
    else if (support === 'insufficient_support') tally.insufficientSupport += 1;
    else tally.noCandidates += 1;
    tally.days.add(day);
    tally.firstMs = tally.firstMs === null ? atMs : Math.min(tally.firstMs, atMs);
    tally.lastMs = tally.lastMs === null ? atMs : Math.max(tally.lastMs, atMs);
    // This feed watches the class-failure-avoidance promotion channel —
    // the policy whose matched-evidence supply the item text describes.
    // Other registered policies' records (tune-weights and kin) accrue
    // under the same shared request→sync chain, so a channel failure
    // still starves this feed through the default policy's own rows;
    // their per-policy supply is the shadow report's --policy view.
    if (policy !== DEFAULT_SHADOW_POLICY) continue;
    fold.records += 1;
    if (support === 'supported') {
      fold.supported += 1;
      if (live !== shadow) fold.disagreedSupported += 1;
      if (job === null) fold.supportedNoJob += 1; else fold.supportedWithJob += 1;
      fold.pending.push({ job: typeof job === 'string' ? job : null, repo });
    } else if (support === 'insufficient_support') {
      fold.insufficientSupport += 1;
    } else {
      fold.noCandidates += 1;
    }
    fold.days.add(day);
    fold.firstMs = fold.firstMs === null ? atMs : Math.min(fold.firstMs, atMs);
    fold.lastMs = fold.lastMs === null ? atMs : Math.max(fold.lastMs, atMs);
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Verdict — supported records joined to resolved outcomes
// ---------------------------------------------------------------------------

/** The outcome fields the join needs — a structural subset of RouterOutcome. */
export interface ShadowSupplyOutcomeRef {
  merged: boolean | null;
  reverted: boolean | null;
  repo: string | null;
}

export interface ShadowSupplyVerdict {
  /** Supported records joined to a resolved outcome — the promotion gate's prospective matched evidence. */
  matched: number;
  /** Resolved outcomes classified good — merged:true, the report's own rule. */
  good: number;
  /** Resolved outcomes classified failure — reverted:true or merged:false. */
  failures: number;
  /** Supported records with a job id that stayed unresolved — no outcome, repo-guard drop, or still open. */
  unresolvedJoinable: number;
  /** Supported records with job === null — structurally unjoinable, counted for the prompt. */
  noJob: number;
}

/** The report's own outcome rule: a recorded revert or an explicit unmerged close is failure; merged is good; else unknown. */
const classifyOutcome = (o: ShadowSupplyOutcomeRef): 'good' | 'failure' | null => {
  if (o.reverted === true || o.merged === false) return 'failure';
  if (o.merged === true) return 'good';
  return null;
};

/**
 * Pure: count the fold's prospective matched evidence. `outcomes` is the
 * job-id → outcome map readRouterOutcomes produces; the repo-match guard
 * mirrors buildShadowPolicyReport (a joined outcome with a different
 * recorded repo never counts). Supported records with job:null land in
 * noJob and can never match; every other supported record is joinable —
 * unresolved stays unresolved, never guessed.
 */
export function shadowSupplyVerdict(
  fold: ShadowSupplyFold,
  outcomes?: ReadonlyMap<string, ShadowSupplyOutcomeRef>,
): ShadowSupplyVerdict {
  const verdict: ShadowSupplyVerdict = { matched: 0, good: 0, failures: 0, unresolvedJoinable: 0, noJob: fold.supportedNoJob };
  for (const pending of fold.pending) {
    if (pending.job === null) continue;
    const joined = outcomes?.get(pending.job);
    const matched = joined !== undefined && (joined.repo === null || joined.repo === pending.repo) ? joined : undefined;
    const outcome = matched === undefined ? null : classifyOutcome(matched);
    if (outcome === 'good') { verdict.matched += 1; verdict.good += 1; }
    else if (outcome === 'failure') { verdict.matched += 1; verdict.failures += 1; }
    else verdict.unresolvedJoinable += 1;
  }
  return verdict;
}

// ---------------------------------------------------------------------------
// Witness — the typed-route journal proves the fleet is actively routing
// ---------------------------------------------------------------------------

export interface RouteShadowWitness {
  /** Rows whose typed decision service returned a validated decision — the only rows that prove routing happened. */
  observed: number;
  /** Epoch seconds the retained observed rows span; null when none recorded. */
  oldestTs: number | null;
  newestTs: number | null;
  /** True when the bounded tail cut older rows — observed is then a lower bound. */
  truncated: boolean;
}

/**
 * Pure: decide whether the typed-route digest proves sustained routing
 * activity inside the window. The witness demands observed (not merely
 * recorded) decisions at the minimum count, a minimum span so a single
 * burst cannot qualify, and a newest row inside the window plus skew —
 * an idle fleet starves nothing.
 */
export function routeShadowWitnessActive(
  digest: { state: string; observed: number; oldest_ts: number | null; newest_ts: number | null; truncated: boolean },
  nowMs: number,
  windowMs: number,
): RouteShadowWitness | null {
  if (digest.state !== 'read' || digest.observed < ROUTE_SHADOW_WITNESS_MIN_OBSERVED ||
      digest.oldest_ts === null || digest.newest_ts === null) return null;
  const spanS = digest.newest_ts - digest.oldest_ts;
  if (spanS < ROUTE_SHADOW_WITNESS_MIN_SPAN_S) return null;
  const newestAgeMs = nowMs - digest.newest_ts * 1000;
  if (newestAgeMs < -ROUTE_SHADOW_STARVATION_FUTURE_SKEW_MS || newestAgeMs > windowMs + ROUTE_SHADOW_STARVATION_FUTURE_SKEW_MS) return null;
  return {
    observed: digest.observed,
    oldestTs: digest.oldest_ts, newestTs: digest.newest_ts, truncated: digest.truncated,
  };
}

// ---------------------------------------------------------------------------
// Per-policy support starvation — a policy that never reaches 'supported'
// ---------------------------------------------------------------------------

export interface ShadowPolicyStarvation {
  policy: ShadowPolicyName;
  tally: ShadowPolicySupplyTally;
}

/**
 * Pure: the non-default policies whose in-window records never produced a
 * 'supported' pick. The default policy is excluded — the channel item
 * above already owns its matched-evidence supply. A policy qualifies only
 * past both bars (records and distinct days), so a newly registered or
 * conditionally quiet policy's first records never read as starvation;
 * supported === 0 is the whole test — any supported record means the
 * policy can form an independent pick and thin-evidence accrual is the
 * sibling feeds' concern, not this one's. Sorted by record count desc
 * then name, capped at ROUTE_SHADOW_POLICY_STARVATION_MAX_ITEMS.
 */
export function shadowPolicyStarvation(fold: ShadowSupplyFold): ShadowPolicyStarvation[] {
  const starved: ShadowPolicyStarvation[] = [];
  for (const [policy, tally] of fold.byPolicy) {
    if (policy === DEFAULT_SHADOW_POLICY) continue;
    if (tally.supported !== 0) continue;
    if (tally.records < ROUTE_SHADOW_POLICY_STARVATION_MIN_RECORDS ||
        tally.days.size < ROUTE_SHADOW_POLICY_STARVATION_MIN_DAYS) continue;
    starved.push({ policy, tally });
  }
  return starved
    .sort((a, b) => b.tally.records - a.tally.records || a.policy.localeCompare(b.policy))
    .slice(0, ROUTE_SHADOW_POLICY_STARVATION_MAX_ITEMS);
}

const POLICY_EVIDENCE = 'Each policy is replayed by the daemon\'s route-shadow-eval-sync off-tick job over metrics/route.shadow-requests.jsonl into advisory route.shadow.v1 records on metrics/route.shadow.jsonl (recordShadowPolicyDecision, src/core/router/shadow-policy.ts). support_status \'supported\' is the only verdict carrying an independent shadow pick the promotion gate could score; \'insufficient_support\' echoes the live lane when the policy\'s per-(repo, work_class, lane) outcome stats are too sparse to rank confidently, and \'no_candidates\' means no eligible lane had stats at all. A policy at zero supported records across a sustained window is starved by its own evidence requirements, not by the channel — the fix is a support-bar or evidence-depth decision, never a live-routing change.';

function policyStarvationPrompt(starved: ShadowPolicyStarvation, fold: ShadowSupplyFold, lowerBound: boolean): string {
  const { policy, tally } = starved;
  const span = tally.firstMs !== null && tally.lastMs !== null ? tally.lastMs - tally.firstMs : 0;
  return [
    `Phantom's route shadow journal records ${tally.records} route.shadow.v1 evaluation(s) for the '${policy}' shadow policy inside the 7-day window across ${tally.days.size} UTC day(s) spanning ${hoursText(span / 1000)} — and not one reached support_status 'supported'.`,
    '',
    `Every record resolved '${tally.insufficientSupport > 0 ? `insufficient_support (${tally.insufficientSupport})` : 'no supported pick'}${tally.noCandidates > 0 ? `, no_candidates (${tally.noCandidates})` : ''}' — the policy never formed an independent shadow pick, so it can never accumulate the prospective matched evidence buildShadowPolicyReport's promotion_gate requires. This is per-policy evidence starvation, distinct from the channel starvation the sibling item describes: the shared request→sync chain delivered all ${tally.records} of this policy's records on time — the starvation is inside the policy's own support verdict, not in record supply.`,
    '',
    `First recorded ${tally.firstMs === null ? 'unknown' : new Date(tally.firstMs).toISOString()}, last ${tally.lastMs === null ? 'unknown' : new Date(tally.lastMs).toISOString()}.${lowerBound ? ' The shadow journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : ''} The class-failure-avoidance channel held ${fold.records} record(s) in the same window.`,
    '',
    POLICY_EVIDENCE,
    '',
    `Decide whether '${policy}' should keep running: read its support bar and the cohort stats it ranks on (evaluateShadowPolicy, src/core/router/shadow-policy.ts), check \`phm route shadow report --policy ${policy}\` for the per-policy tallies and off-policy estimate, and weigh whether its evidence requirements fit the outcome depth the fleet actually produces. If the policy is redundant with a better-supported sibling or its signal cannot transfer, retire or retune it; if it is young and the window is just too short, report no-change and let the next window decide. ${NO_CHANGE}`,
  ].join('\n');
}

function policyStarvationItem(policy: ShadowPolicyName, prompt: string, repo: string): CloudBacklogItem {
  return {
    // Stable per-policy identity: a refresh re-derives the same id however
    // the tallies move, so appendUserBacklogItems adds only what is new.
    id: `route-shadow-policy-starvation-${sha(`policy:${policy}`)}`,
    title: `Shadow policy '${policy}' never reaches supported — evidence starved`.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'route-shadow',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * The per-policy support-starvation items — pure over the supply fold, no
 * I/O. Emits one item per qualifying non-default policy, capped; the
 * default policy is excluded (the channel item owns it) and any policy
 * with even one 'supported' record is left to the sibling feeds.
 */
export function shadowPolicyStarvationItems(
  fold: ShadowSupplyFold,
  repo: string,
  lowerBound: boolean,
): CloudBacklogItem[] {
  return shadowPolicyStarvation(fold).map((s) =>
    policyStarvationItem(s.policy, policyStarvationPrompt(s, fold, lowerBound), repo));
}

// ---------------------------------------------------------------------------
// Item builder
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is metrics/route.shadow.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): `phm route shadow eval --record` and the daemon\'s route-shadow-eval-sync off-tick job both append one advisory route.shadow.v1 record per evaluation through recordShadowPolicyDecision (src/core/router/shadow-policy.ts) — the request\'s repo/task_class/work_class/tier_hint, the eligible lane set, the live router\'s pick, the class-failure-avoidance policy\'s pick, the support verdict and the per-lane outcome stats it ranked on — always dispatched:false, never touching live routing. The sync\'s supply is metrics/route.shadow-requests.jsonl: `phm route decide` — the verb dispatchd\'s per-tick observe_typed_route samples on the first ready queue row — appends each request+live pair as route.shadow-request.v1 (ASHLR_ROUTE_SHADOW_RECORD=0 opts out), and syncRouteShadowEvaluations (src/core/router/shadow-request-sync.ts) replays the watermark-bounded backlog on the self-improvement cadence into the same records. dispatchd\'s route.explain.v1 rows and the daemon\'s beside-dispatch shadows (~/.ashlr/routing/decisions.jsonl) remain separate channels. Until this feed the supply side had no reader at all — shadow-route-backlog folds the journal\'s recurring adverse divergence, which needs records first, so a starving channel never became work.';

const NO_CHANGE = 'If the window has rolled forward, the fleet\'s routing activity has moved off the typed path this witness measures (no route.decide samples means no request rows for the sync to evaluate), foundry.selfImprove is off so the cadence never runs the sync, ASHLR_ROUTE_SHADOW_RECORD=0 is set on the dispatcher environment, the promotion gate\'s evidence requirement is expected to be met by hand, or this checkout is not the fleet repository the journals describe — report no-change and name the evidence.';

const hoursText = (seconds: number): string =>
  seconds >= 7_200 ? `${(seconds / 3_600).toFixed(1)} hours` : `${Math.max(1, Math.round(seconds / 60))} minutes`;

const ageText = (nowMs: number, tsSec: number | null): string => {
  if (tsSec === null) return 'unknown';
  const ageMs = nowMs - tsSec * 1000;
  if (ageMs < 0) return 'in the future (clock skew)';
  if (ageMs < 3_600_000) return `${Math.max(1, Math.round(ageMs / 60_000))} minute(s) ago`;
  if (ageMs < 172_800_000) return `${(ageMs / 3_600_000).toFixed(1)} hour(s) ago`;
  return `${(ageMs / 86_400_000).toFixed(1)} day(s) ago`;
};

function starvationPrompt(
  kind: 'missing' | 'no-in-window-records' | 'no-matched-evidence' | 'thin-evidence',
  fold: ShadowSupplyFold,
  verdict: ShadowSupplyVerdict,
  witness: RouteShadowWitness,
  nowMs: number,
  lowerBound: boolean,
): string {
  const spanS = witness.newestTs !== null && witness.oldestTs !== null ? witness.newestTs - witness.oldestTs : 0;
  const lead = kind === 'missing'
    ? 'Phantom\'s route shadow journal does not exist — `phm route shadow eval --record` has never recorded on this install — while the typed router keeps recording observed routing decisions.'
    : kind === 'no-in-window-records'
      ? `Phantom's route shadow journal holds no valid route.shadow.v1 records inside the 7-day window${fold.invalidRows > 0 ? ` (${fold.invalidRows} retained line(s) failed the producer contract)` : ''} — every retained row is stale or malformed — while the typed router keeps recording observed routing decisions.`
      : kind === 'no-matched-evidence'
        ? `Phantom's route shadow journal records shadow-policy evaluations but none of them produced prospective matched evidence — supported records joined to zero resolved outcomes inside the 7-day window — while the typed router keeps recording observed routing decisions.`
        : `Phantom's route shadow journal produces prospective matched evidence at a trickle — ${verdict.matched} resolved supported record↔outcome pair(s) inside the 7-day window, below the recurring bar of ${ROUTE_SHADOW_MIN_MATCHED_EVIDENCE} — while the typed router keeps recording observed routing decisions.`;
  return [
    lead,
    '',
    `The witness: metrics/route.explain.jsonl holds ${witness.observed} observed typed-route decision(s) spanning ${hoursText(spanS)}, the newest ${ageText(nowMs, witness.newestTs)}${witness.truncated ? ' (retained-tail lower bound)' : ''}. The supply: ${fold.records} valid route.shadow.v1 record(s) inside the window${fold.invalidRows > 0 ? `, ${fold.invalidRows} retained line(s) failed the producer contract` : ''} across ${fold.days.size} UTC day(s) — ${fold.supported} supported pick(s) (${fold.disagreedSupported} disagreeing with the live lane), ${fold.insufficientSupport} insufficient_support echo(es), ${fold.noCandidates} no_candidates row(s). Of the supported records ${fold.supportedWithJob} carried a job id and ${fold.supportedNoJob} carried none — job-less evals can never join an outcome. The join resolved ${verdict.matched} pair(s) (${verdict.good} good, ${verdict.failures} failure) with ${verdict.unresolvedJoinable} joinable record(s) still unknown.`,
    '',
    `buildShadowPolicyReport's promotion_gate requires prospective matched evidence before any live routing change (requires_prospective_matched_evidence: true, automatic_escalation: false). At this supply rate the gate's evidence never arrives fast enough: the automatic chain — \`phm route decide\` request capture into metrics/route.shadow-requests.jsonl plus the daemon's route-shadow-eval-sync replay into route.shadow.jsonl — exists, so matched pairs should accrue at fleet pace; when they do not, one of its links is broken or starved.`,
    '',
    `First recorded ${fold.firstMs === null ? 'unknown' : new Date(fold.firstMs).toISOString()}, last ${fold.lastMs === null ? 'unknown' : new Date(fold.lastMs).toISOString()}.${lowerBound ? ' The shadow journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : ''}`,
    '',
    EVIDENCE,
    '',
    `Trace the automatic chain link by link before touching the policy: (1) is dispatchd still sampling \`phm route decide\` per tick — metrics/route.explain.jsonl observed rows say yes, and metrics/route.shadow-requests.jsonl should hold matching route.shadow-request.v1 rows whose request carries \`job\` (the sampled ready row's id, route-id-shaped and non-parked) plus any declared \`work_class\` — a journal of job-less requests yields only structurally unjoinable records (check ASHLR_ROUTE_SHADOW_RECORD is not '0' in the dispatcher environment); (2) is the request journal accumulating — a thin or absent route.shadow-requests.jsonl while route.explain rows flow means the capture write is failing or disabled; (3) is the daemon's route-shadow-eval-sync running — foundry.selfImprove must be true for the every-20th-tick cadence, and metrics/route.shadow-eval.json is its byte-offset watermark (absent or stale beside a growing request journal means the sync never ran or keeps deferring); (4) are evaluated rows landing — route.shadow.jsonl records' \`at\` stamps should track the sync's cadence. A sync that defers on evidence-read failures shows state 'deferred' in its result; per-row failures are counted, never retried. If every link is healthy and matched evidence still trickles, the constraint is outcome resolution time (jobs must reach MERGED/CLOSED before classifyOutcome resolves them) — name that and report no-change. ${NO_CHANGE}`,
  ].join('\n');
}

function starvationItem(prompt: string, repo: string): CloudBacklogItem {
  return {
    // Constant fleet-level identity: the starvation condition is one
    // channel, so a refresh re-derives the same id however the
    // underlying kind or counts move.
    id: `route-shadow-starvation-${sha('fleet:route-shadow-evidence')}`,
    title: 'Route shadow policy starved of prospective matched evidence'.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'route-shadow',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * The fleet-level starvation item. Total: a missing witness journal, a
 * quiet fleet (no sustained observed typed decisions inside the
 * window), another repository, a shadow journal that cannot be
 * characterized (unreadable/non-file), an unverifiable outcome join
 * (the outcome ledger itself unreadable while joinable records exist),
 * or supply at or above the matched-evidence bar all yield no items
 * rather than throwing into discovery.
 */
export async function routeShadowStarvationBacklogItems(
  opts: RouteShadowStarvationItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence runsRoot() applies: an absolute ASHLR_RUNS_DIR wins,
    // then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? ROUTE_SHADOW_STARVATION_WINDOW_MS;

    // Witness first — cheap gate before touching the shadow journal or
    // the outcome projection: no proven routing activity, no claim.
    const typed = await readTypedDecisions({ runsDir });
    const witness = routeShadowWitnessActive(typed, nowMs, windowMs);
    if (witness === null) return [];

    const path = opts.journalPath ?? join(runsDir, SHADOW_POLICY_LEDGER_RELATIVE);
    const tail = await readLedgerTail(path, ROUTE_SHADOW_STARVATION_TAIL_BYTES);
    if (tail.state === 'unreadable' || tail.state === 'not-file') return [];
    const fold = tail.state === 'read' ? foldShadowSupplyJournal(tail.text, nowMs, windowMs) : emptySupplyFold();
    // Per-policy support starvation needs no outcome join — a policy at
    // zero 'supported' records starves on its own evidence requirements
    // regardless of how the channel's matched pairs resolve. Compute it
    // once so every early return below still carries the policy items.
    const lowerBound = tail.state === 'read' && tail.truncated;
    const policyItems = shadowPolicyStarvationItems(fold, repo, lowerBound);

    // The outcome join runs only when joinable supported records exist —
    // a journal of job-less evals or non-supported rows can never match
    // and never pays for the heavy read.
    let verdict: ShadowSupplyVerdict;
    if (fold.supportedWithJob === 0) {
      verdict = shadowSupplyVerdict(fold);
    } else {
      const outcomesRead = await readRouterOutcomes({ runsDir });
      // 'read' is the only trustworthy state; 'missing' means no outcome
      // was ever recorded so matched is truly zero. Anything else leaves
      // the join unverifiable — unknown stays unknown for the channel
      // item, while the policy items (which never join outcomes) still emit.
      if (outcomesRead.state !== 'read' && outcomesRead.state !== 'missing') return policyItems;
      const outcomeMap = new Map<string, ShadowSupplyOutcomeRef>(
        outcomesRead.outcomes.map((o) => [o.job_id, { merged: o.merged, reverted: o.reverted, repo: o.repo }]),
      );
      verdict = shadowSupplyVerdict(fold, outcomeMap);
    }

    if (verdict.matched >= ROUTE_SHADOW_MIN_MATCHED_EVIDENCE) return policyItems;
    const kind = tail.state === 'missing' ? 'missing'
      : fold.records === 0 ? 'no-in-window-records'
      : verdict.matched === 0 ? 'no-matched-evidence'
      : 'thin-evidence';
    const prompt = starvationPrompt(kind, fold, verdict, witness, nowMs, lowerBound);
    return [starvationItem(prompt, repo), ...policyItems];
  } catch {
    return [];
  }
}
