/**
 * shadow-policy-overview.ts — every registered shadow policy's recorded
 * tallies in ONE bounded tail read and ONE outcome fold.
 *
 * `phm route shadow report --policy <name>` answers for a single policy:
 * buildShadowPolicyReport (src/core/router/shadow-policy.ts) reads the
 * route.shadow.jsonl tail, keeps that policy's route.shadow.v1 records
 * and joins them to readRouterOutcomes — the heavy nine-ledger fold —
 * for the agreed/disagreed and matched-outcome tallies plus the
 * off-policy IPS/SNIPS estimate the promotion gate reads. `phm route
 * explain` surfaces only the class-failure-avoidance report as
 * `shadow_comparison`; the other registered policies — tune-weights,
 * tokens-per-merge, ci-first-pass, wall-time-per-merge,
 * review-acceptance, merge-latency, empty-finish-rate,
 * merge-queue-friction, review-load, launch-failure-rate,
 * provider-wall-rate, empty-error-rate, pool-throttle-rate,
 * queue-wait, nonzero-exit-rate, revert-rate, publish-yield,
 * empty-starvation-rate, pool-pct-per-merge, publish-wait,
 * diff-size, session-handoff-rate, launch-give-up-rate,
 * break-master-rate, ci-wall, batch-retry-rate, noop-rate,
 * cost-per-merge, cache-write-share, recovery-respawn-rate,
 * launch-footprint, cpu-footprint, memory-headroom, passk,
 * node-failure-rate and session-pool-lease-rate — accrue
 * the same prospective matched evidence on the same journal, but an
 * operator had to already know each policy's name and run its report
 * separately before any of it was visible. A report with no --policy
 * is no answer either: it blends every policy's records into one
 * tally set whose off-policy estimate mixes heterogeneous behavior
 * policies — the blend the explain comment refuses for exactly that
 * reason.
 *
 * buildShadowPolicyOverview closes the visibility gap without the
 * N-fold cost: it reads the same SHADOW_POLICY_LEDGER_LIMIT-bounded
 * tail once, keeps every contract-valid record grouped by its
 * `policy` field, runs readRouterOutcomes at most once (skipped
 * entirely when no retained record could resolve anything — no
 * joinable job id and no supported disagreement whose shadow pick
 * could carry a same-cohort rate),
 * and emits the same headline tallies the per-policy report computes
 * — decisions, agreement, support verdicts and the resolved/unknown
 * outcome rates — per policy, sorted by name. It deliberately stops
 * short of the off-policy IPS/SNIPS estimate and the per-(repo,
 * task_class, work_class) breakdown: those stay the per-policy
 * report's verdict surface, and `phm route shadow report --policy
 * <name>` remains the promotion-gate read. The overview answers the
 * cheaper question explain actually asks — which policies have
 * accrued matched evidence and how their disagreements resolve.
 *
 * Honesty rules, same as the report it mirrors:
 *  - Rows count only under the writer's contract, field by field —
 *    the same rejection conditions parseShadowRecord applies
 *    (schema/advisory/dispatched tags, a registered policy name,
 *    route-id-shaped repo and job-or-null, non-empty task_class,
 *    route-id-shaped eligible_lanes, the support_status vocabulary,
 *    string-or-null lanes), so the overview's per-policy cells never
 *    count a row the per-policy report would drop. Disagreement is
 *    recomputed as both lanes recorded and differing — the stored
 *    `disagreed` flag is never trusted, and a no_candidates row's null
 *    shadow_lane is absent evidence, never a divergence. Fields the
 *    tallies do not consume (reason_codes, lane_stats,
 *    behavior_propensities) are not re-validated; the report's own
 *    parser defaults or drops them without rejecting the row either.
 *    work_class, tier_hint and shadow_lane ARE consumed — by the
 *    disagreement counterfactual below — and get the report parser's
 *    own defaulting (an invalid work_class reads as the pre-field
 *    null, a non-string tier_hint as 'work'), never a rejection.
 *  - The outcome join is the report's own: a record pairs only when
 *    its job id joins an outcome AND the joined outcome's recorded
 *    repo is absent or equal — a cross-repo join never counts —
 *    and the reward is merged:true→1, reverted:true or
 *    merged:false→0, anything else unknown. Unknown stays null,
 *    never 0.
 *  - A missing or unreadable journal yields the same state the
 *    report reports with an empty policies list; malformed lines
 *    are counted in invalid_rows, never guessed.
 *  - Truncation is stated: `truncated` reports the bounded tail cut
 *    older rows, so every tally is a lower bound over the retained
 *    window exactly as the report's are.
 */

import { join } from 'node:path';

import { routeIdSchema, routeWorkClassSchema, type RouteRequest } from '../routing/decision-schema.js';
import {
  isLedgerRecord,
  parseJsonObjectLine,
  readLedgerTail,
  readRouterOutcomes,
  resolveRouterRunsDir,
  type LedgerTailState,
  type RouterOutcome,
} from './outcomes.js';
import {
  isShadowPolicyName,
  shadowRequestWorkClass,
  SHADOW_POLICY_LEDGER_LIMIT,
  SHADOW_POLICY_LEDGER_RELATIVE,
  SHADOW_POLICY_RECORD_SCHEMA,
  type ShadowPolicyName,
  type ShadowWorkClass,
} from './shadow-policy.js';

export const SHADOW_POLICY_OVERVIEW_SCHEMA = 'route.shadow-overview.v1' as const;

const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;

/** The per-policy headline tallies — the report's outcomes block, scoped to one policy. */
export interface ShadowPolicyOverviewOutcomes {
  resolved: number;
  unknown: number;
  live_good_rate: number | null;
  agreed_good_rate: number | null;
  disagreed_live_good_rate: number | null;
  disagreed_shadow_cohort_known: number;
  disagreed_shadow_cohort_resolved: number;
  disagreed_shadow_cohort_good_rate: number | null;
}

export interface ShadowPolicyOverviewRow {
  policy: ShadowPolicyName;
  total_decisions: number;
  agreed: number;
  disagreed: number;
  insufficient_support: number;
  no_candidates: number;
  outcomes: ShadowPolicyOverviewOutcomes;
}

export interface ShadowPolicyOverview {
  schema: typeof SHADOW_POLICY_OVERVIEW_SCHEMA;
  advisory: true;
  dispatched: false;
  state: LedgerTailState;
  truncated: boolean;
  path: string;
  invalid_rows: number;
  /** One row per policy observed in the retained tail, sorted by name. */
  policies: ShadowPolicyOverviewRow[];
}

/** The fields the overview consumes, extracted under the writer's contract. */
interface OverviewRecord {
  policy: ShadowPolicyName;
  repo: string;
  job: string | null;
  disagreed: boolean;
  support: 'supported' | 'insufficient_support' | 'no_candidates';
  shadow_lane: string | null;
  work_class: ShadowWorkClass | null;
  tier_hint: RouteRequest['tier_hint'];
}

/**
 * The writer's contract, field by field — the same rejection conditions
 * parseShadowRecord (shadow-policy.ts) applies, so a row counts here
 * exactly when the per-policy report would count it. `disagreed` is
 * recomputed from the lanes — both recorded and differing — never read
 * from the stored flag.
 */
function parseOverviewRecord(raw: unknown): OverviewRecord | null {
  if (!isLedgerRecord(raw)) return null;
  const r = raw;
  if (r['schema'] !== SHADOW_POLICY_RECORD_SCHEMA || r['advisory'] !== true || r['dispatched'] !== false) return null;
  const policy = r['policy'];
  if (typeof policy !== 'string' || !isShadowPolicyName(policy)) return null;
  const repo = r['repo'];
  if (typeof repo !== 'string' || !routeIdSchema.safeParse(repo).success) return null;
  const taskClass = r['task_class'];
  if (typeof taskClass !== 'string' || !taskClass) return null;
  const eligible = r['eligible_lanes'];
  if (!Array.isArray(eligible) || !eligible.every(l => typeof l === 'string' && routeIdSchema.safeParse(l).success)) return null;
  const support = r['support_status'];
  if (support !== 'supported' && support !== 'insufficient_support' && support !== 'no_candidates') return null;
  const live = r['live_lane'];
  const shadow = r['shadow_lane'];
  const job = r['job'];
  if ((live !== null && typeof live !== 'string') || (shadow !== null && typeof shadow !== 'string')) return null;
  if (job !== null && (typeof job !== 'string' || !routeIdSchema.safeParse(job).success)) return null;
  // The counterfactual's cohort keys get parseShadowRecord's own
  // defaulting: an invalid work_class reads as the pre-field null (the
  // tier-derived class then applies), a non-string tier_hint as 'work'.
  const workClass = routeWorkClassSchema.safeParse(r['work_class']);
  return {
    policy,
    repo,
    job: job as string | null,
    // Same disagreement rule parseShadowRecord applies: both lanes must
    // be recorded and differ — a no_candidates row's null shadow_lane is
    // absent evidence, never a divergence.
    disagreed: live !== null && shadow !== null && live !== shadow,
    support: support as OverviewRecord['support'],
    shadow_lane: shadow as string | null,
    work_class: workClass.success ? workClass.data : null,
    tier_hint: (typeof r['tier_hint'] === 'string' ? r['tier_hint'] : 'work') as RouteRequest['tier_hint'],
  };
}

/** The report's outcome reward: held merge good, reverted/closed failure, anything else unknown. */
function outcomeReward(o: Pick<RouterOutcome, 'merged' | 'reverted'>): number | null {
  if (o.reverted === true || o.merged === false) return 0;
  if (o.merged === true) return 1;
  return null;
}

interface PolicyCell {
  total: number; agreed: number; disagreed: number;
  insufficientSupport: number; noCandidates: number;
  resolved: number; unknown: number;
  goodTotal: number; agreedRes: number; agreedGood: number;
  disagreedRes: number; disagreedGood: number;
  shadowCohortKnown: number; shadowCohortResolved: number; shadowCohortRateSum: number;
}

function emptyCell(): PolicyCell {
  return {
    total: 0, agreed: 0, disagreed: 0, insufficientSupport: 0, noCandidates: 0,
    resolved: 0, unknown: 0, goodTotal: 0, agreedRes: 0, agreedGood: 0, disagreedRes: 0, disagreedGood: 0,
    shadowCohortKnown: 0, shadowCohortResolved: 0, shadowCohortRateSum: 0,
  };
}

function cellRow(policy: ShadowPolicyName, c: PolicyCell): ShadowPolicyOverviewRow {
  return {
    policy,
    total_decisions: c.total,
    agreed: c.agreed,
    disagreed: c.disagreed,
    insufficient_support: c.insufficientSupport,
    no_candidates: c.noCandidates,
    outcomes: {
      resolved: c.resolved,
      unknown: c.unknown,
      live_good_rate: c.resolved > 0 ? round4(c.goodTotal / c.resolved) : null,
      agreed_good_rate: c.agreedRes > 0 ? round4(c.agreedGood / c.agreedRes) : null,
      disagreed_live_good_rate: c.disagreedRes > 0 ? round4(c.disagreedGood / c.disagreedRes) : null,
      disagreed_shadow_cohort_known: c.shadowCohortKnown,
      disagreed_shadow_cohort_resolved: c.shadowCohortResolved,
      disagreed_shadow_cohort_good_rate: c.shadowCohortKnown > 0 ? round4(c.shadowCohortRateSum / c.shadowCohortKnown) : null,
    },
  };
}

/**
 * Fold the recorded route.shadow.v1 journal into per-policy tallies.
 * Read-only: the journal is read once through readLedgerTail's bounded
 * no-follow tail at SHADOW_POLICY_LEDGER_LIMIT — the same bound the
 * per-policy report uses — and readRouterOutcomes runs only when at
 * least one retained record could resolve an outcome or a
 * same-cohort counterfactual rate.
 */
export async function buildShadowPolicyOverview(opts: { runsDir?: string } = {}): Promise<ShadowPolicyOverview> {
  const runsDir = resolveRouterRunsDir(opts.runsDir);
  const path = join(runsDir, SHADOW_POLICY_LEDGER_RELATIVE);
  const tail = await readLedgerTail(path, SHADOW_POLICY_LEDGER_LIMIT);
  const skeleton = (state: LedgerTailState, truncated: boolean, invalidRows: number): ShadowPolicyOverview => ({
    schema: SHADOW_POLICY_OVERVIEW_SCHEMA, advisory: true, dispatched: false,
    state, truncated, path, invalid_rows: invalidRows, policies: [],
  });
  if (tail.state !== 'read') return skeleton(tail.state, false, 0);

  const records: OverviewRecord[] = [];
  let invalidRows = 0;
  for (const line of tail.text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = parseOverviewRecord(parseJsonObjectLine(line));
    if (!parsed) { invalidRows += 1; continue; }
    records.push(parsed);
  }

  const cells = new Map<ShadowPolicyName, PolicyCell>();
  for (const rec of records) {
    const cell = cells.get(rec.policy) ?? emptyCell();
    cell.total += 1;
    if (rec.disagreed) cell.disagreed += 1; else cell.agreed += 1;
    if (rec.support === 'no_candidates') cell.noCandidates += 1;
    else if (rec.support === 'insufficient_support') cell.insufficientSupport += 1;
    cells.set(rec.policy, cell);
  }

  // The outcome fold is the expensive half — run it only when some
  // retained record could actually resolve something: a joinable job
  // id for the outcome tallies, or a supported disagreement whose
  // shadow pick could carry a same-cohort rate (the counterfactual
  // resolves off OTHER jobs' outcomes, so a job-less request journal
  // can still owe the fold an answer).
  const needsOutcomes = records.some(rec => rec.job !== null
    || (rec.support === 'supported' && rec.disagreed && rec.shadow_lane !== null));
  if (needsOutcomes) {
    const outcomesRead = await readRouterOutcomes({ runsDir });
    const outcomeByJob = new Map(outcomesRead.outcomes.map(o => [o.job_id, o]));
    // The disagreement counterfactual's cohort tallies — the same
    // (repo, work_class, lane) grouping the per-policy report indexes,
    // folded once here so every policy cell's shadow-pick rate is an
    // O(1) lookup. An outcome with no recorded repo or lane never joins
    // a policy cohort; an unresolved outcome counts in neither tally.
    const cohortIndex = new Map<string, { good: number; resolved: number }>();
    for (const o of outcomesRead.outcomes) {
      if (o.repo === null || o.lane === null) continue;
      const reward = outcomeReward(o);
      if (reward === null) continue;
      const key = JSON.stringify([o.repo, o.work_class, o.lane]);
      const cell = cohortIndex.get(key) ?? { good: 0, resolved: 0 };
      cell.resolved += 1;
      if (reward === 1) cell.good += 1;
      cohortIndex.set(key, cell);
    }
    for (const rec of records) {
      const cell = cells.get(rec.policy)!;
      // The shadow pick's realized same-cohort rate — the report's own
      // counterfactual, scoped to this policy's records. The cohort
      // class re-derives through shadowRequestWorkClass so records
      // written before the work_class field existed resolve the class
      // their evaluation actually grouped on.
      if (rec.support === 'supported' && rec.disagreed && rec.shadow_lane !== null) {
        const cohortClass = shadowRequestWorkClass({ tier_hint: rec.tier_hint, work_class: rec.work_class ?? undefined });
        const cohort = cohortIndex.get(JSON.stringify([rec.repo, cohortClass, rec.shadow_lane]));
        if (cohort !== undefined && cohort.resolved > 0) {
          cell.shadowCohortKnown += 1;
          cell.shadowCohortResolved += cohort.resolved;
          cell.shadowCohortRateSum += cohort.good / cohort.resolved;
        }
      }
      const joined = rec.job !== null ? outcomeByJob.get(rec.job) : undefined;
      const matched = joined && (joined.repo === null || joined.repo === rec.repo) ? joined : undefined;
      const reward = matched ? outcomeReward(matched) : null;
      if (reward === null) { cell.unknown += 1; continue; }
      cell.resolved += 1;
      cell.goodTotal += reward;
      if (rec.disagreed) { cell.disagreedRes += 1; cell.disagreedGood += reward; }
      else { cell.agreedRes += 1; cell.agreedGood += reward; }
    }
  } else {
    for (const rec of records) cells.get(rec.policy)!.unknown += 1;
  }

  const policies = [...cells.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([policy, cell]) => cellRow(policy, cell));
  return { ...skeleton('read', tail.truncated, invalidRows), policies };
}
