/**
 * Route shadow-policy prospective matched evidence → self-improvement
 * backlog items.
 *
 * `phm route decide` journals route.shadow-request.v1 rows and the
 * daemon's route-shadow-eval-sync off-tick job
 * (src/core/router/shadow-request-sync.ts) replays every registered
 * shadow policy — class-failure-avoidance, tokens-per-merge,
 * ci-first-pass, wall-time-per-merge, review-acceptance,
 * merge-latency, empty-finish-rate, merge-queue-friction,
 * review-load, launch-failure-rate, provider-wall-rate,
 * empty-error-rate, pool-throttle-rate, queue-wait,
 * nonzero-exit-rate, revert-rate, publish-yield,
 * empty-starvation-rate, pool-pct-per-merge, publish-wait,
 * diff-size, session-handoff-rate, launch-give-up-rate,
 * break-master-rate, ci-wall, batch-retry-rate, noop-rate,
 * cost-per-merge, cache-write-share, recovery-respawn-rate,
 * launch-footprint, cpu-footprint, memory-headroom, passk,
 * node-failure-rate, session-pool-lease-rate, quota-wall-rate,
 * modeled-cost-per-merge, review-defect-rate, skip-decline-rate,
 * defer-rate, preferred-lane-keep-rate, usage-coverage,
 * already-done-rate and repeat-task-rate always,
 * tune-weights whenever metrics/router-weights.jsonl retains a
 * class-scoped proposal — into
 * advisory route.shadow.v1 records on <runs>/metrics/route.shadow.jsonl
 * (recordShadowPolicyDecision, src/core/router/shadow-policy.ts). Each
 * record carries the live pick, the policy's pick, the support verdict
 * and the job id the outcome join resolves.
 *
 * buildShadowPolicyReport (`phm route shadow report --policy <name>`,
 * also surfaced as shadow_comparison inside `phm route explain` and the
 * router-tune cohort shadow block) folds those records into the
 * off-policy IPS/SNIPS estimate and stamps promotion_gate —
 * requires_prospective_matched_evidence: true, automatic_escalation:
 * false, "a statement of principle, not a threshold". The gate's whole
 * premise is that live routing may change only after the shadow policy
 * has accumulated prospective matched evidence: records whose job id
 * joins a resolved outcome. Until now that aggregate had exactly one
 * producer — the manual report — so evidence could accrue for weeks
 * with nobody ever computing the verdict it exists to feed. The
 * sibling feeds watch the two failure directions (adverse divergence
 * in shadow-route-backlog, thin supply in
 * route-shadow-starvation-backlog) but neither fires when the evidence
 * is simply SUFFICIENT: matched pairs at a level where the off-policy
 * estimate is worth reading.
 *
 * shadowPolicyEvidenceBacklogItems carries the sufficiency direction
 * into discoverBacklog: for each registered policy whose in-window
 * records join to at least SHADOW_POLICY_EVIDENCE_MIN_PAIRS resolved
 * record↔outcome pairs — the same join buildShadowPolicyReport applies
 * (job-id lookup, repo-match guard, reverted-or-unmerged is failure,
 * merged is good, anything else stays unknown) — with at least
 * SHADOW_POLICY_EVIDENCE_MIN_DISAGREED of those pairs disagreeing with
 * the live pick, it emits ONE item naming the policy, quoting the
 * tallies and pointing the session at the report that holds the actual
 * off-policy verdict. A policy whose records never disagree with live
 * has nothing to promote; a policy whose evidence is still thin stays
 * silent (the starvation feed owns that direction for
 * class-failure-avoidance).
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail at SHADOW_POLICY_LEDGER_LIMIT — the same
 *    8 MiB bound the report itself uses; the outcome join runs
 *    readRouterOutcomes only when at least one policy's joinable
 *    records could reach the pairs bar, so a quiet journal never pays
 *    for the heavy fold. A missing or unreadable journal yields no
 *    items; malformed lines are counted and quoted, never guessed.
 *  - Rows count only under the writer's contract, field by field:
 *    schema 'route.shadow.v1', advisory true, dispatched false, a
 *    registered policy name, routeId-shaped repo/lanes/job-or-null, a
 *    support_status inside the writer's vocabulary, both lanes
 *    lane-shaped-or-null and a parseable `at` inside the window plus
 *    the sibling folds' five-minute future skew. Disagreement is
 *    recomputed as live_lane !== shadow_lane with both lanes non-null —
 *    the stored disagreed flag is never trusted, and insufficient_
 *    support echoes plus no_candidates rows can never count as
 *    divergence.
 *  - Matched evidence mirrors the report's own definition: a record
 *    pairs only when its job joins an outcome through the canonical
 *    readRouterOutcomes projection under the repo-match guard
 *    (a joined outcome with a different recorded repo never counts)
 *    AND resolves good or failure AND carries both lanes — the exact
 *    set summarizeOffPolicy scores. Records with job:null are
 *    structurally unjoinable and counted separately; joinable records
 *    whose outcome never resolves stay unresolved, never guessed.
 *  - Emitted only for the fleet's own repository. The journal describes
 *    this install's routing machinery and carries no repo column the
 *    item could self-target, so items emit only when the backlog
 *    target's repository name is 'phantom' — the same last-segment
 *    rule the sibling fleet-evidence sources apply.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows every prompt says the tallies are lower bounds.
 *  - Dedup is downstream: the item id hashes the policy name — never
 *    counts or timestamps — so a refresh re-derives the same id while
 *    the policy stays over the bar and a policy whose evidence ages out
 *    simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { routeIdSchema } from '../routing/decision-schema.js';
import { readLedgerTail, readRouterOutcomes } from '../router/outcomes.js';
import {
  isShadowPolicyName,
  SHADOW_POLICY_LEDGER_LIMIT,
  SHADOW_POLICY_LEDGER_RELATIVE,
  SHADOW_POLICY_NAMES,
  SHADOW_POLICY_RECORD_SCHEMA,
  type ShadowPolicyName,
} from '../router/shadow-policy.js';

/** Evidence window: the sibling fleet-evidence convention, in milliseconds because the journal stamps ISO `at`. */
export const SHADOW_POLICY_EVIDENCE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on row timestamps, the sibling folds' convention. */
const SHADOW_POLICY_EVIDENCE_FUTURE_SKEW_MS = 300_000;
/**
 * Resolved record↔outcome pairs a policy needs before its prospective
 * matched evidence is worth an off-policy read — the sibling feeds'
 * fleet-level materiality bar (weight-replay's eight-divergence floor).
 * Below it the IPS/SNIPS estimate is inside sampling noise.
 */
export const SHADOW_POLICY_EVIDENCE_MIN_PAIRS = 8;
/**
 * Disagreed pairs among the resolved set a policy needs before there is
 * anything to promote — a policy that never routes differently from
 * live has no counterfactual verdict to evaluate.
 */
export const SHADOW_POLICY_EVIDENCE_MIN_DISAGREED = 2;
/**
 * Items one call may emit — at most one per registered policy, so the
 * registry itself is the bound and the cap derives from it: a fixed
 * literal already lagged the registry once (4 → 6 → 11 → 14 while the
 * policy count grew past it), silently starving the lowest-ranked
 * crossing policies of their promotion item. Deriving keeps every
 * registered policy emittable as the registry grows.
 */
export const SHADOW_POLICY_EVIDENCE_MAX_ITEMS = SHADOW_POLICY_NAMES.length;
const SHADOW_POLICY_EVIDENCE_ITEM_HARD_MAX = SHADOW_POLICY_NAMES.length;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: shadow evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface ShadowPolicyEvidenceItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/route.shadow.jsonl; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in milliseconds (default SHADOW_POLICY_EVIDENCE_WINDOW_MS). */
  windowMs?: number;
  /** Journal override (default: <runsDir>/metrics/route.shadow.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default SHADOW_POLICY_EVIDENCE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const SUPPORT_STATUSES: ReadonlySet<string> = new Set(['supported', 'insufficient_support', 'no_candidates']);
const isLane = (value: unknown): value is string => typeof value === 'string' && routeIdSchema.safeParse(value).success;
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const isoOrNull = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Fold — per-policy record census plus the joinable pending set
// ---------------------------------------------------------------------------

/** One both-lanes record awaiting the outcome join. */
interface PendingPair {
  job: string | null;
  repo: string;
  disagreed: boolean;
  day: string;
}

/** Per-policy in-window evidence; resolved fields fill in during the join phase. */
interface PolicyEvidence {
  policy: ShadowPolicyName;
  records: number;
  supported: number;
  insufficientSupport: number;
  noCandidates: number;
  /** Both lanes recorded and different — recomputed, the stored flag is never trusted. */
  disagreed: number;
  /** Both lanes recorded — the maximum possible resolved pairs. */
  pending: PendingPair[];
  // Join phase:
  pairs: number;
  pairsGood: number;
  pairsFailures: number;
  pairsDisagreed: number;
  pairDays: Set<string>;
  unresolvedJoinable: number;
  noJobPairs: number;
  firstMs: number | null;
  lastMs: number | null;
}

const newPolicyEvidence = (policy: ShadowPolicyName): PolicyEvidence => ({
  policy, records: 0, supported: 0, insufficientSupport: 0, noCandidates: 0, disagreed: 0,
  pending: [], pairs: 0, pairsGood: 0, pairsFailures: 0, pairsDisagreed: 0,
  pairDays: new Set(), unresolvedJoinable: 0, noJobPairs: 0, firstMs: null, lastMs: null,
});

export interface ShadowPolicyEvidenceFold {
  /** Valid in-window shadow records across every registered policy. */
  records: number;
  /** Retained-tail lines that failed JSON parse or the producer contract. */
  invalidRows: number;
  /** Per-policy evidence, keyed by policy name; insertion order follows first sighting. */
  policies: Map<ShadowPolicyName, PolicyEvidence>;
}

/**
 * Pure: fold one journal tail into per-policy evidence. Rows outside the
 * window, malformed JSON, wrong schema/advisory/dispatched envelope,
 * unregistered policy names, bad routeId shapes, unsupported
 * support_status values and unparseable `at` stamps are skipped —
 * counted invalid when they fail the contract, ignored when merely
 * out of window. Only records carrying BOTH lanes enter `pending`:
 * insufficient_support echoes live (live === shadow, never a
 * disagreement) and no_candidates carries no shadow pick, so neither
 * can produce a counterfactual pair — though both still count toward
 * the policy's support tallies and the records total.
 */
export function foldShadowPolicyJournal(text: string, nowMs: number, windowMs: number): ShadowPolicyEvidenceFold {
  const fold: ShadowPolicyEvidenceFold = { records: 0, invalidRows: 0, policies: new Map() };
  const since = nowMs - windowMs;
  const until = nowMs + SHADOW_POLICY_EVIDENCE_FUTURE_SKEW_MS;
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
    fold.records += 1;
    let cell = fold.policies.get(policy);
    if (cell === undefined) {
      cell = newPolicyEvidence(policy);
      fold.policies.set(policy, cell);
    }
    cell.records += 1;
    if (support === 'supported') cell.supported += 1;
    else if (support === 'insufficient_support') cell.insufficientSupport += 1;
    else cell.noCandidates += 1;
    const disagreed = live !== null && shadow !== null && live !== shadow;
    if (disagreed) cell.disagreed += 1;
    cell.firstMs = cell.firstMs === null ? atMs : Math.min(cell.firstMs, atMs);
    cell.lastMs = cell.lastMs === null ? atMs : Math.max(cell.lastMs, atMs);
    if (live !== null && shadow !== null) {
      cell.pending.push({
        job: typeof job === 'string' ? job : null,
        repo,
        disagreed,
        day: dayOf(atMs),
      });
    }
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Join — resolved record↔outcome pairs, the report's own matched evidence
// ---------------------------------------------------------------------------

/** The outcome fields the join needs — a structural subset of RouterOutcome. */
export interface ShadowPolicyOutcomeRef {
  merged: boolean | null;
  reverted: boolean | null;
  repo: string | null;
}

/** The report's own outcome rule: a recorded revert or an explicit unmerged close is failure; merged is good; else unknown. */
const classifyOutcome = (o: ShadowPolicyOutcomeRef): 'good' | 'failure' | null => {
  if (o.reverted === true || o.merged === false) return 'failure';
  if (o.merged === true) return 'good';
  return null;
};

/**
 * Pure: resolve each policy's pending records against the outcome map.
 * `outcomes` is the job-id → outcome map readRouterOutcomes produces;
 * the repo-match guard mirrors buildShadowPolicyReport (a joined outcome
 * with a different recorded repo never counts). A pending record pairs
 * only when its outcome resolves good or failure — the exact set
 * summarizeOffPolicy scores; job:null records are structurally
 * unjoinable, unresolved joins stay unresolved, never guessed.
 */
export function resolveShadowPolicyPairs(
  fold: ShadowPolicyEvidenceFold,
  outcomes?: ReadonlyMap<string, ShadowPolicyOutcomeRef>,
): void {
  for (const cell of fold.policies.values()) {
    for (const pending of cell.pending) {
      if (pending.job === null) { cell.noJobPairs += 1; continue; }
      const joined = outcomes?.get(pending.job);
      const matched = joined !== undefined && (joined.repo === null || joined.repo === pending.repo) ? joined : undefined;
      const verdict = matched === undefined ? null : classifyOutcome(matched);
      if (verdict === null) { cell.unresolvedJoinable += 1; continue; }
      cell.pairs += 1;
      if (verdict === 'good') cell.pairsGood += 1; else cell.pairsFailures += 1;
      if (pending.disagreed) { cell.pairsDisagreed += 1; }
      cell.pairDays.add(pending.day);
    }
    cell.pending = [];
  }
}

/** True when a policy's resolved pairs clear both materiality bars. */
function crossesEvidenceBar(cell: PolicyEvidence): boolean {
  return cell.pairs >= SHADOW_POLICY_EVIDENCE_MIN_PAIRS && cell.pairsDisagreed >= SHADOW_POLICY_EVIDENCE_MIN_DISAGREED;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

/** How each registered policy's pick is named inside item text — exhaustive over the union so a new policy must name itself here. */
const POLICY_PHRASE: Record<ShadowPolicyName, string> = {
  'class-failure-avoidance': 'the class-failure-avoidance shadow policy',
  'tune-weights': 'the tune-weights shadow policy (the recorded `phm router tune --apply` weight proposals replayed on live requests)',
  'tokens-per-merge': 'the tokens-per-merge shadow policy (the lane whose held merges recorded the fewest tokens per merge, replayed on live requests)',
  'ci-first-pass': 'the ci-first-pass shadow policy (the lane whose recorded CI first-pass rate in the cohort is highest, replayed on live requests)',
  'wall-time-per-merge': 'the wall-time-per-merge shadow policy (the lane whose held merges recorded the lowest mean wall_s per merge, replayed on live requests)',
  'review-acceptance': 'the review-acceptance shadow policy (the lane whose recorded cross-model review accept rate in the cohort is highest, replayed on live requests)',
  'merge-latency': 'the merge-latency shadow policy (the lane whose held merges recorded the lowest mean ttm_s per merge, replayed on live requests)',
  'empty-finish-rate': 'the empty-finish-rate shadow policy (the lane whose cohort outcomes recorded the lowest empty-finish rate, replayed on live requests)',
  'merge-queue-friction': 'the merge-queue-friction shadow policy (the lane whose queue-observed cohort outcomes recorded the lowest merge-queue friction rate, replayed on live requests)',
  'review-load': 'the review-load shadow policy (the lane whose findings-known cohort outcomes recorded the lowest mean Devin review-gate findings count, replayed on live requests)',
  'launch-failure-rate': 'the launch-failure-rate shadow policy (the lane whose dispatched cohort outcomes recorded the lowest launch-failure rate, replayed on live requests)',
  'provider-wall-rate': 'the provider-wall-rate shadow policy (the lane whose run-evidenced cohort outcomes recorded the lowest provider-wall rate, replayed on live requests)',
  'empty-error-rate': 'the empty-error-rate shadow policy (the lane whose classification-evidenced cohort outcomes recorded the lowest infra-error share of classified empty finishes, replayed on live requests)',
  'pool-throttle-rate': 'the pool-throttle-rate shadow policy (the lane whose run-evidenced cohort outcomes recorded the lowest slot-throttle rate, replayed on live requests)',
  'queue-wait': 'the queue-wait shadow policy (the lane whose cohort outcomes recorded the lowest mean queue_wait_s admission latency, replayed on live requests)',
  'nonzero-exit-rate': 'the nonzero-exit-rate shadow policy (the lane whose exit-recorded cohort outcomes recorded the lowest non-clean-exit rate, replayed on live requests)',
  'revert-rate': 'the revert-rate shadow policy (the lane whose merged cohort outcomes recorded the lowest merge-revert rate, replayed on live requests)',
  'publish-yield': 'the publish-yield shadow policy (the lane whose publish-evidenced cohort outcomes recorded the highest pr-class share at the publish station, replayed on live requests)',
  'empty-starvation-rate': 'the empty-starvation-rate shadow policy (the lane whose tag-evidenced cohort outcomes recorded the lowest pool_cap share of tagged empty finishes, replayed on live requests)',
  'pool-pct-per-merge': 'the pool-pct-per-merge shadow policy (the lane whose held merges recorded the lowest mean pool_pct_used subscription-pool burn per merge, replayed on live requests)',
  'publish-wait': 'the publish-wait shadow policy (the lane whose cohort outcomes recorded the lowest mean publish_wait_s finish-to-publish-station latency, replayed on live requests)',
  'diff-size': 'the diff-size shadow policy (the lane whose cohort outcomes recorded the lowest mean diff_lines additions-plus-deletions total per finished job, replayed on live requests)',
  'session-handoff-rate': 'the session-handoff-rate shadow policy (the lane whose wall-check-evidenced cohort outcomes recorded the lowest session-handoff advisory rate, replayed on live requests)',
  'launch-give-up-rate': 'the launch-give-up-rate shadow policy (the lane whose severity-resolved launch-attempt cohort outcomes recorded the lowest launch give-up share, replayed on live requests)',
  'break-master-rate': 'the break-master-rate shadow policy (the lane whose merged cohort outcomes recorded the lowest recorded default-branch breakage share, replayed on live requests)',
  'ci-wall': 'the ci-wall shadow policy (the lane whose cohort outcomes recorded the lowest mean CI wall seconds per outcome, replayed on live requests)',
  'batch-retry-rate': 'the batch-retry-rate shadow policy (the lane whose word-evidenced cohort outcomes recorded the lowest batch-member requeue share, replayed on live requests)',
  'noop-rate': 'the noop-rate shadow policy (the lane whose verdict-evidenced cohort outcomes recorded the lowest terminal no-op share, replayed on live requests)',
  'cost-per-merge': 'the cost-per-merge shadow policy (the lane whose held merges recorded the lowest mean cost_usd billed spend per merge, replayed on live requests)',
  'cache-write-share': 'the cache-write-share shadow policy (the lane whose mix-evidenced cohort outcomes recorded the lowest mean tokens_cache_write / tokens_total share, replayed on live requests)',
  'recovery-respawn-rate': 'the recovery-respawn-rate shadow policy (the lane whose finish-evidenced cohort outcomes recorded the lowest claude recovery-respawn rate, replayed on live requests)',
  'launch-footprint': 'the launch-footprint shadow policy (the lane whose probe-evidenced cohort outcomes recorded the lowest mean first-minute peak process count, replayed on live requests)',
  'cpu-footprint': 'the cpu-footprint shadow policy (the lane whose probe-evidenced cohort outcomes recorded the lowest mean first-minute CPU percent of one core, replayed on live requests)',
  'memory-headroom': 'the memory-headroom shadow policy (the lane whose launch-evidenced cohort outcomes recorded the highest mean launch-time host memory free percentage, replayed on live requests)',
  'passk': 'the passk shadow policy (the lane whose score-evidenced cohort outcomes recorded the highest mean eval pass^k score, replayed on live requests)',
  'node-failure-rate': 'the node-failure-rate shadow policy (the lane whose verdict-evidenced cohort outcomes recorded the lowest node-runner failure share, replayed on live requests)',
  'session-pool-lease-rate': 'the session-pool-lease-rate shadow policy (the lane whose pool-evidenced cohort outcomes recorded the lowest session-pool lease-expiry share, replayed on live requests)',
  'quota-wall-rate': 'the quota-wall-rate shadow policy (the lane whose run-evidenced cohort outcomes recorded the lowest quota-wall share — the credits_exhausted/usage_limit slice of detected pool throttles, replayed on live requests)',
  'modeled-cost-per-merge': 'the modeled-cost-per-merge shadow policy (the lane whose held merges recorded the lowest mean modeled_cost_usd modeled spend per merge, replayed on live requests)',
  'review-defect-rate': 'the review-defect-rate shadow policy (the lane whose judged, reason-evidenced cohort outcomes recorded the lowest defect-citing reject share, replayed on live requests)',
  'skip-decline-rate': 'the skip-decline-rate shadow policy (the lane whose decline-evidenced cohort outcomes recorded the lowest standing skip-gate decline share, replayed on live requests)',
  'defer-rate': 'the defer-rate shadow policy (the lane whose defer-evidenced cohort outcomes recorded the lowest standing keep-queued share, replayed on live requests)',
  'preferred-lane-keep-rate': 'the preferred-lane-keep-rate shadow policy (the lane whose preferred-evidenced cohort outcomes recorded the highest market hint-keep share — chosen_lane === preferred_lane on the newest route_decision — replayed on live requests)',
  'usage-coverage': 'the usage-coverage shadow policy (the lane whose usage-evidenced cohort outcomes recorded the highest token-capture share — a standing measured tokens_total over the outcomes whose retained window recorded usage provenance — replayed on live requests)',
  'already-done-rate': 'the already-done-rate shadow policy (the lane whose dupcheck-evidenced cohort outcomes recorded the lowest already-on-master share — a standing skip decision or a recorded already_done tag — replayed on live requests)',
  'repeat-task-rate': 'the repeat-task-rate shadow policy (the lane whose task-identified cohort outcomes recorded the lowest redundant-repeat share — non-delivering members of multiply-run task identities where a sibling held a merge — replayed on live requests)',
  'failure-class-coverage': 'the failure-class-coverage shadow policy (the lane whose classifiable-failure cohort outcomes recorded the highest failure_class attribution share — the finish row\'s classified-empty error/unknown kinds and the launch give_up reason — replayed on live requests)',
  'merge-conflict-rate': 'the merge-conflict-rate shadow policy (the lane whose queue-observed cohort outcomes recorded the lowest merge-conflict share — a conflict blocked reason or conflict event row on the standing PR\'s merge_queue record — replayed on live requests)',
  'acus-per-merge': 'the acus-per-merge shadow policy (the lane whose held merges recorded the lowest mean acus billed ACU spend per merge — the Devin lane\'s sessions.db total_acu_cost, the only cost figure subscription lanes record in a billed unit — replayed on live requests)',
  'merge-check-failure-rate': 'the merge-check-failure-rate shadow policy (the lane whose queue-observed cohort outcomes recorded the lowest failed-check share — a check_observed failure row on the standing PR\'s merge_queue record — replayed on live requests)',
  'merge-recut-rate': 'the merge-recut-rate shadow policy (the lane whose queue-observed cohort outcomes recorded the lowest recut-request share — a recut_requested row on the standing PR\'s merge_queue record — replayed on live requests)',
  'hint-execution-rate': 'the hint-execution-rate shadow policy (the lane whose hinted-and-executed cohort outcomes recorded the highest share whose standing execution lane IS the declared preferred_lane — the claim-side hint-fidelity figure preferred-lane-keep-rate\'s decision-side keep cannot see — replayed on live requests)',
  'merge-retry-rate': 'the merge-retry-rate shadow policy (the lane whose queue-observed cohort outcomes recorded the lowest merge-retry share — a retry_requested or retry_failed row on the standing PR\'s merge_queue record — replayed on live requests)',
  'merge-review-block-rate': 'the merge-review-block-rate shadow policy (the lane whose queue-observed cohort outcomes recorded the lowest merge-review-block share — a \'review\' blocked reason on the standing PR\'s merge_queue record — replayed on live requests)',
  'review-unjudged-rate': 'the review-unjudged-rate shadow policy (the lane whose review-evidenced cohort outcomes recorded the lowest cross-model review non-verdict share — a newest failed or skipped verdict over every recorded review verdict — replayed on live requests)',
  'launch-local-failure-rate': 'the launch-local-failure-rate shadow policy (the lane whose launch-evidenced cohort outcomes recorded the lowest local-infrastructure launch-failure share — a launch_failed receipt whose reason names a launcher timeout, interruption, script error, local backend or host resource death — replayed on live requests)',
  'diff-breadth': 'the diff-breadth shadow policy (the lane whose cohort outcomes recorded the lowest mean diff_files file count per finished job, replayed on live requests)',
};

const EVIDENCE = 'The evidence is <runs>/metrics/route.shadow.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR) — one advisory route.shadow.v1 record per evaluated dispatch request, appended by recordShadowPolicyDecision (src/core/router/shadow-policy.ts) as `phm route shadow eval --record` and, on real traffic, by the daemon\'s route-shadow-eval-sync off-tick job (syncRouteShadowEvaluations in src/core/router/shadow-request-sync.ts) folding the route.shadow-request.v1 rows `phm route decide` appends per sampled dispatch. buildShadowPolicyReport (`phm route shadow report --policy <name>`) folds the same journal into the off-policy IPS/SNIPS estimate and stamps promotion_gate — requires_prospective_matched_evidence: true, automatic_escalation: false, a statement of principle rather than a threshold — and its matched evidence is exactly this feed\'s resolved record↔outcome pairs: records whose job id joins a resolved outcome under the repo-match guard with both lanes recorded.';

const NO_CHANGE = 'If the window has rolled forward, the policy\'s records stopped disagreeing with live (the recorded proposals were re-tuned or retired, or the failure-avoidance premise was fixed), the matched pairs trace to a misjoined outcome source already corrected, the fleet\'s routing moved off the sampled typed path so fresh evidence stopped accruing, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

function evidencePrompt(cell: PolicyEvidence, lowerBound: boolean, invalidRows: number): string {
  const policy = cell.policy;
  const firstSeen = isoOrNull(cell.firstMs);
  const lastSeen = isoOrNull(cell.lastMs);
  const support = `${cell.supported} supported, ${cell.insufficientSupport} insufficient_support, ${cell.noCandidates} no_candidates`;
  const unresolved = cell.unresolvedJoinable + cell.noJobPairs;
  const unresolvedNote = unresolved > 0 ? ` ${unresolved} further both-lane record(s) stayed unresolved or carried no job id.` : '';
  const invalidNote = invalidRows > 0 ? ` ${invalidRows} retained line(s) failed the producer contract.` : '';
  const boundNote = lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';
  return [
    `Phantom's route shadow journal holds prospective matched evidence for ${POLICY_PHRASE[policy]}: inside the 7-day window its records join to ${cell.pairs} resolved record↔outcome pair(s) — ${cell.pairsGood} good, ${cell.pairsFailures} failure — of which ${cell.pairsDisagreed} disagreed with the lane the live router actually chose. First recorded ${firstSeen ?? 'unknown'}, last ${lastSeen ?? 'unknown'}.`,
    '',
    `That is the evidence buildShadowPolicyReport's promotion_gate requires before any live routing change (requires_prospective_matched_evidence: true, automatic_escalation: false — a statement of principle, not a threshold). The gate's matched evidence has now accrued to a level where the off-policy estimate is worth reading, and until now the only producer of that verdict was \`phm route shadow report --policy ${policy}\` — a report someone had to run — so accrued evidence never became work.`,
    '',
    `Support tally: ${support}; ${cell.disagreed} in-window record(s) disagreed with live overall; the ${cell.pairs} resolved pair(s) span ${cell.pairDays.size} distinct day(s).${unresolvedNote}${invalidNote}${boundNote}`,
    '',
    EVIDENCE,
    '',
    `Run \`phm route shadow report --policy ${policy} --json\` and read the verdict it computes over this same journal: off_policy.ips/snips/effective_sample_size/max_weight (the IPS/SNIPS estimate of what the shadow policy's picks would have earned against the recorded behavior), outcomes.live_good_rate versus disagreed_live_good_rate, and outcomes.disagreed_shadow_cohort_known/disagreed_shadow_cohort_resolved/disagreed_shadow_cohort_good_rate (the realized same-cohort good-rate the shadow pick's lane demonstrably posts on the work it would have been routed — the counterfactual read to weigh against what live actually resolved on the disagreed jobs), lane_evidence for the freshest per-(repo, work_class) per-lane evidence snapshot each pick was ranked on, and by_task_class for where the disagreement concentrates. If the estimate favors the shadow policy on evidence the gate accepts — enough effective sample, no dominating weight, disagreements recurring rather than one burst — propose the smallest live-routing change the evidence supports: for tune-weights that is a bounded consumer of the recorded router.weights.v1 multipliers in the routing/market decision path; for class-failure-avoidance it is wiring the failure-avoidance signal into the live scorer; for tokens-per-merge it is wiring the recorded per-merge token cost into the live scorer's lane ranking; for ci-first-pass it is wiring the recorded CI first-pass rate into the live scorer's lane ranking; for wall-time-per-merge it is wiring the recorded per-merge wall time into the live scorer's lane ranking; for review-acceptance it is wiring the recorded cross-model review accept rate into the live scorer's lane ranking; for merge-latency it is wiring the recorded per-merge opened-to-merged latency into the live scorer's lane ranking; for empty-finish-rate it is wiring the recorded per-launch empty-finish rate into the live scorer's lane ranking; for merge-queue-friction it is wiring the recorded merge-queue friction rate into the live scorer's lane ranking; for review-load it is wiring the recorded mean Devin review-gate findings count into the live scorer's lane ranking; for launch-failure-rate it is wiring the recorded per-cohort launch-failure rate into the live scorer's lane ranking; for provider-wall-rate it is wiring the recorded per-cohort provider-wall rate into the live scorer's lane ranking; for empty-error-rate it is wiring the recorded per-cohort empty-error rate into the live scorer's lane ranking; for pool-throttle-rate it is wiring the recorded per-cohort slot-throttle rate into the live scorer's lane ranking; for queue-wait it is wiring the recorded per-cohort admission latency into the live scorer's lane ranking; for nonzero-exit-rate it is wiring the recorded per-cohort non-clean-exit rate into the live scorer's lane ranking; for revert-rate it is wiring the recorded per-cohort merge-revert rate into the live scorer's lane ranking; for publish-yield it is wiring the recorded per-cohort publish-station yield into the live scorer's lane ranking; for empty-starvation-rate it is wiring the recorded per-cohort capacity-starvation share of tagged empty finishes into the live scorer's lane ranking; for pool-pct-per-merge it is wiring the recorded per-merge subscription-pool burn into the live scorer's lane ranking; for publish-wait it is wiring the recorded per-cohort finish-to-publish-station latency into the live scorer's lane ranking; for diff-size it is wiring the recorded per-cohort diff size into the live scorer's lane ranking; for session-handoff-rate it is wiring the recorded per-cohort session-handoff advisory rate into the live scorer's lane ranking; for launch-give-up-rate it is wiring the recorded per-cohort launch give-up share into the live scorer's lane ranking; for break-master-rate it is wiring the recorded per-cohort default-branch breakage rate into the live scorer's lane ranking; for ci-wall it is wiring the recorded per-cohort mean CI wall into the live scorer's lane ranking; for batch-retry-rate it is wiring the recorded per-cohort batch-member requeue share into the live scorer's lane ranking; for noop-rate it is wiring the recorded per-cohort terminal no-op share into the live scorer's lane ranking; for cost-per-merge it is wiring the recorded per-merge billed cost into the live scorer's lane ranking; for cache-write-share it is wiring the recorded per-cohort cache-write token share into the live scorer's lane ranking; for recovery-respawn-rate it is wiring the recorded per-cohort claude recovery-respawn rate into the live scorer's lane ranking; for launch-footprint it is wiring the recorded per-cohort first-minute launch peak-process mean into the live scorer's lane ranking; for cpu-footprint it is wiring the recorded per-cohort first-minute launch mean-CPU figure into the live scorer's lane ranking; for memory-headroom it is wiring the recorded per-cohort launch-time host memory headroom into the live scorer's lane ranking; for passk it is wiring the recorded per-cohort eval pass^k score into the live scorer's lane ranking; for node-failure-rate it is wiring the recorded per-cohort node-runner failure share into the live scorer's lane ranking; for session-pool-lease-rate it is wiring the recorded per-cohort session-pool lease-expiry share into the live scorer's lane ranking; for quota-wall-rate it is wiring the recorded per-cohort quota-wall share into the live scorer's lane ranking; for modeled-cost-per-merge it is wiring the recorded per-cohort modeled spend per merge into the live scorer's lane ranking; for review-defect-rate it is wiring the recorded per-cohort defect-citing reject share into the live scorer's lane ranking; for skip-decline-rate it is wiring the recorded per-cohort standing skip-decline share into the live scorer's lane ranking; for defer-rate it is wiring the recorded per-cohort standing keep-queued share into the live scorer's lane ranking; for preferred-lane-keep-rate it is wiring the recorded per-cohort market hint-keep share into the live scorer's lane ranking; for usage-coverage it is wiring the recorded per-cohort token-capture share into the live scorer's lane ranking; for already-done-rate it is wiring the recorded per-cohort already-on-master share into the live scorer's lane ranking; for repeat-task-rate it is wiring the recorded per-cohort redundant-repeat share into the live scorer's lane ranking; for failure-class-coverage it is wiring the recorded per-cohort failure-attribution coverage into the live scorer's lane ranking; for merge-conflict-rate it is wiring the recorded per-cohort merge-conflict share into the live scorer's lane ranking; for acus-per-merge it is wiring the recorded per-cohort billed ACU spend per merge into the live scorer's lane ranking; for merge-check-failure-rate it is wiring the recorded per-cohort merge-check-failure share into the live scorer's lane ranking; for merge-recut-rate it is wiring the recorded per-cohort merge-recut share into the live scorer's lane ranking; for hint-execution-rate it is wiring the recorded per-cohort hint-execution share into the live scorer's lane ranking; for merge-retry-rate it is wiring the recorded per-cohort merge-retry share into the live scorer's lane ranking; for merge-review-block-rate it is wiring the recorded per-cohort merge-review-block share into the live scorer's lane ranking; for review-unjudged-rate it is wiring the recorded per-cohort review non-verdict share into the live scorer's lane ranking; for launch-local-failure-rate it is wiring the recorded per-cohort local launch-failure share into the live scorer's lane ranking; for diff-breadth it is wiring the recorded per-cohort diff breadth into the live scorer's lane ranking. If the estimate is null, degenerate or driven by a misjoined outcome source (wrong repo guard, a work_class that never populates, stale proposals), fix the join or the proposals instead — and if the evidence does not justify promotion, document why where the next audit reads it so this item stops re-asserting. ${NO_CHANGE}`,
  ].join('\n');
}

function evidenceItem(cell: PolicyEvidence, repo: string, lowerBound: boolean, invalidRows: number): CloudBacklogItem {
  return {
    id: `shadow-policy-evidence-${sha(cell.policy)}`,
    title: `Shadow policy '${cell.policy}' accrued ${cell.pairs} prospective matched pairs — evaluate promotion`.slice(0, MAX_TITLE_CHARS),
    prompt: evidencePrompt(cell, lowerBound, invalidRows),
    area: 'route-shadow',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the shadow policies' accrued prospective matched
 * evidence. Total: a missing journal, another repository, a quiet
 * journal (no policy past the pairs/disagreed bars — the outcome read
 * is skipped entirely unless a policy's joinable records could reach
 * the bar) or any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function shadowPolicyEvidenceBacklogItems(opts: ShadowPolicyEvidenceItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? SHADOW_POLICY_EVIDENCE_WINDOW_MS;
    const path = opts.journalPath ?? join(runsDir, SHADOW_POLICY_LEDGER_RELATIVE);
    const tail = await readLedgerTail(path, SHADOW_POLICY_LEDGER_LIMIT);
    if (tail.state !== 'read') return [];
    const fold = foldShadowPolicyJournal(tail.text, nowMs, windowMs);
    if (fold.policies.size === 0) return [];
    // Cheap gate before the heavy outcome read: a policy can cross the
    // bar only when its both-lane records could reach the pairs bar AND
    // its disagreed records could reach the disagreed bar — cell.disagreed
    // counts both-lane disagreements, the maximum possible pairsDisagreed.
    const joinable = [...fold.policies.values()].filter((c) =>
      c.pending.length >= SHADOW_POLICY_EVIDENCE_MIN_PAIRS && c.disagreed >= SHADOW_POLICY_EVIDENCE_MIN_DISAGREED);
    if (joinable.length === 0) return [];
    const outcomesRead = await readRouterOutcomes({ runsDir });
    const outcomeMap = new Map<string, ShadowPolicyOutcomeRef>(
      outcomesRead.outcomes.map((o) => [o.job_id, { merged: o.merged, reverted: o.reverted, repo: o.repo }]),
    );
    resolveShadowPolicyPairs(fold, outcomeMap);
    const cells = [...fold.policies.values()]
      .filter(crossesEvidenceBar)
      .sort((a, b) => b.pairs - a.pairs || a.policy.localeCompare(b.policy));
    const limit = Math.max(1, Math.min(opts.limit ?? SHADOW_POLICY_EVIDENCE_MAX_ITEMS, SHADOW_POLICY_EVIDENCE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => evidenceItem(cell, repo, tail.truncated, fold.invalidRows));
  } catch {
    return [];
  }
}
