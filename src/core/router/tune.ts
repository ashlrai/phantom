import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { MEMORY_GUARD } from '../resources/lane-autopilot.js';
import type {
  CommunityAreaTally,
  CommunitySeatOutcome,
  CommunitySeatsCoverage,
  CommunitySeatsState,
  OutsidePrCommunitySeatsRead,
} from './community-seats.js';
import type {
  ControllerQualityRead,
  ControllerQualityReceipt,
  ControllerQualityState,
} from './controller-quality.js';
import { routeIdSchema } from '../routing/decision-schema.js';
import {
  DEFAULT_SHADOW_POLICY,
  SHADOW_POLICY_LEDGER_LIMIT,
  SHADOW_POLICY_LEDGER_RELATIVE,
  SHADOW_POLICY_RECORD_SCHEMA,
  type ShadowSupportStatus,
} from './shadow-policy.js';
import {
  incrementTally,
  rankTallyEntries,
  readLedgerFile,
  readLedgerTail,
  readRouterOutcomes,
  type LedgerReadState,
  type RouterOutcome,
  type RouterOutcomeRead,
} from './outcomes.js';
import {
  ROUTER_WEIGHTS_LEDGER_LIMIT, ROUTER_WEIGHTS_RELATIVE, ROUTER_WEIGHTS_SCHEMA,
} from './weights-journal.js';

// Outcome-driven router weight proposals (ENDSTATE D5 first step). Folds the
// recorded router.outcome.v1 jobs ledger, enriched by work-market.v1
// route_decision rows (work_class, chosen_lane), into per-(work_class, lane)
// cohorts and emits bounded router.weights.v1 proposals relative to the
// work-class pool merge rate. Everything is advisory: --apply only appends
// proposal rows to metrics/router-weights.jsonl; no router, bandit, queue
// or spend path routes on that journal — its one consumer is the
// route-shadow-eval-sync's tune-weights shadow policy, which replays the
// recorded proposals against real route requests as observational
// evidence (src/core/router/tune-weight-ledger.ts +
// shadow-request-sync.ts). Unknown evidence stays null, never 0. Merge evidence
// follows the sibling outcome folds: an outcome whose merge was recorded as
// reverted stays resolved — its merge state is known — but never counts as a
// held merge, so merge_rate, the pool rate, cost_per_merged_usd and every
// emitted weight rest on held merges only. The work-market join reads the
// same bounded newest-bytes tail readRouterOutcomes applies, reporting
// truncated coverage instead of refusing an oversized ledger whole. Each
// cohort also tallies the review evidence the outcome fold already joined —
// the standing PR's newest cross-model verdict (cross_review) and newest
// Devin review-gate observation (review_load) — as advisory context beside
// the weight inputs, the same tallies router.weight-proposals carries; they
// describe how much review the cohort's PRs attracted and never feed the
// weight. A third advisory block, `non_held`, tallies the recorded verdicts
// on the cohort's member outcomes that produced no held merge — closed,
// reverted or still unresolved — the same failure/productivity/launch-
// decision/provider-wall evidence router.weight-proposals' unknown cohort
// carries, so a weight proposal's merge-rate evidence shows what the rest
// of the cohort's work actually recorded — including the fleet's recorded
// post-hoc empty-job tags (`empty_tags`, the job.empty-tag.v1 triage the
// sibling tallies as unknown_empty_tags) beside the finish row's own
// empty_class. The launch-decision verdicts
// (skipped/deferred/noop) carry their recorded reason tallies beside the
// counts — the standing decline's skip_reason (or `code:<skip_code>` for a
// gate-code-only decline, 'unlabeled' when the verdict row recorded no
// bounded reason), the keep-queued defer_reason and the terminal no-op
// noop_reason — the same keys the sibling's unknown_skip_reasons,
// unknown_defer_reasons and unknown_noop_reasons tallies apply, so a
// cohort whose non-held work was declined already-merged reads
// differently than one declined task_empty_repeat_24h. The block also
// carries the sibling unknown cohort's remaining verdict detail —
// `publish_inferred` (reaper-inferred publish verdicts), the
// `defer_covered`/`noop_covered` non-self cover cites and the
// `handoff_lanes`/`handoff_targets` tallies completing the advisory's
// trigger/lane/target triple, plus a nested `market` block carrying the
// market's recorded routing verdict on the same members — the sibling's
// unknown_market_* cluster: decision coverage, reason-code and per-lane
// rejection tallies, the chosen-lane agree/diverge split under the same
// recorded-lane gate market_decisions applies, declared hints and
// override codes — queue-side routing-intent context that names where
// the market sent the cohort's unexplained work, never the weight — and
// a nested `merge_queue` block carrying the merge-events.jsonl queue
// evidence the outcome fold joined for the same members' standing PRs —
// the sibling's unknown_merge_queue_* cluster: evidence coverage,
// blocked reasons, failed and required-failed check observations, the
// checks-passed boundary verdict, conflicts, retries and recuts — so a
// cohort's unexplained work reads with the post-publish friction the
// queue recorded while its merge verdict stayed unheld, never the
// weight. A `held_environment` block is the
// held-side complement for the three provider-environment families
// non_held tallies — the session-handoff advisory, the confirmed
// autobackoff provider-wall hold and the slot-throttle pool
// detection: those joins are attempt evidence a later merge verdict
// never clears, so a held merge can carry a recorded wall the
// non_held gate excludes, and the block folds the same per-family
// gates and label tallies over exactly the merges the cohort's
// weight rests on — the same per-group figures
// router.weight-proposals' known cohort reports, partitioned with
// non_held so no member counts twice. A fourth advisory
// block, `merge_queue`, tallies the merge-events.jsonl queue evidence the
// outcome fold already joined — blocked reasons, failed and required-failed check
// observations, the checks-passed boundary verdict, conflicts, retries and
// recuts — the same post-publish friction tallies router.weight-proposals
// carries, so a cohort's held-merge rate resting on queue-blocked or
// check-failed PRs reads the recorded mix beside it. The report's
// `inputs.evidence` block carries the outcome fold's own health for every
// side ledger it joined — the same per-source states the sibling
// router.weight-proposals, weight-replay and eval-dataset reports surface —
// so a cohort tally that reads empty can be told apart from a ledger that
// was missing, unreadable or cut: unknown coverage stays visible, never
// implied by a zero count. Each cohort also tallies the recorded
// launch_failed receipts the outcome fold joined — the classified
// launch-death reason/class/action labels plus the recorded cumulative
// attempt depth — the same launch-churn tallies router.weight-proposals
// carries, so a cohort whose held merges each burned recorded launch
// failures reads the churn beside its merge rate. Each cohort also
// tallies the recorded dupcheck-gate evidence the outcome fold already
// joined — the `queue.dupcheck-event.v1` rows of metrics/dupcheck.jsonl
// the pre-launch duplicate screen writes before the dispatcher claims
// a row: `dupcheck_known` counts members carrying a standing decision
// or outcome tag and `dupcheck.actions`/`dupcheck.tags` tally the
// recorded skip/warn/launch words and post-hoc already_done
// confirmations, the same per-group figures router.weight-proposals
// carries as dupcheck_known/actions/tags, folded here over every
// member outcome — held merges included, since the gate verdict is
// launch-side evidence about the attempt. Advisory only — none of it
// feeds the weight, and inputs.evidence.dupcheck reports the ledger's
// own health so an empty tally reads as absent coverage, never a
// recorded zero. Three further advisory
// blocks carry the recorded host environment the outcome fold already
// joined — the same per-group figures router.weight-proposals reports:
// `launch_probe` tallies the launch-cost.jsonl fleet.launch-cost.v1
// first-minute process/CPU probe (the `measured` full-window subset plus
// per-figure coverage and means), `launch_vitals` the dispatchd launch
// receipts' host mem_free_pct/swap_gb readings at dispatch time and
// `pool_vitals` the slot-throttle detector's host readings at detection
// time — each vitals block keeping per-signal coverage, means and a
// `pressured` count under the fleet's own MEMORY_GUARD severe legs, so a
// cohort whose merge evidence was produced under recorded host pressure
// reads differently than one built on headroom. All advisory — none of it
// feeds the weight. Each cohort also reports `usage_known` and a `usage`
// block over the recorded resource-consumption evidence the outcome fold
// already joined — the same per-group figures router.weight-proposals
// carries as its tokens/token-mix/acus/pool_pct_used/modeled_cost/
// usage_missing/diff evidence, folded here over every member outcome:
// the finish row's `tokens_total` and its `tokens_in`/`tokens_out`/
// `tokens_cache_read`/`tokens_cache_write` breakdown (the four share
// means under the sibling fold's validity rule — fresh input is
// tokens_in minus the cache figures), the Devin lane's `acus` spend,
// the reward ledger's `pool_pct_used` subscription percentage points,
// the job-cost-model ledger's `modeled_cost_usd` estimate, the
// `usage_missing` capture-gap coverage count and the finish row's
// `diff_files`/`diff_lines`. Every figure keeps its own unit and
// coverage — tokens, ACU, percentage points, modeled USD, files and
// lines never sum or average together — so a cohort's merge rate
// built on subscription lanes reads the consumption evidence
// `cost_per_merged_usd` cannot show (that figure covers only
// cost_usd-recording lanes), and a cohort whose merges were cheap
// token-wise but heavy on modeled spend reads the recorded mix beside
// it. `usage_sources_known`/`usage_sources` tally the finish row's
// `usage_source` measurement-path label — which recorded path
// (devin-sessions-db, claude-result-json, tokens-line) supplied the
// cohort's usage figures — the same per-group top-labels
// router.weight-proposals carries, so a cohort whose consumption
// evidence arrived mostly through the fallback path reads
// differently than one measured first-hand. Advisory only — none of
// it feeds the weight; the block is null when no member recorded a
// consumption signal, never zero-filled.
// The report also carries the outside-PR community-seat
// tallies the caller supplies through `communitySeats` — the same
// metrics/outside-pr-outcomes.jsonl fold router.weight-proposals reports:
// per-attributed-agent merge/closure verdicts plus the journaled
// latency, review, CI, diff-size and per-area evidence for non-fleet PRs.
// That journal is independent of the jobs ledger — the seats report
// whenever a read was supplied, even when the outcome fold found no
// usable jobs ledger — and outside PRs carry no lane or work_class, so
// the tallies are advisory context beside the proposals, never folded
// into a cohort or its weight. Each cohort also tallies the recorded
// composition evidence the outcome fold already joined — the same
// per-group figures router.weight-proposals reports, folded here over
// every member outcome (resolved or not, the cohort's attempts):
// `repos`/`models`/`tiers`/`sublanes` tally the bounded repo label,
// executor model, queue tier and broker-share sublane words;
// `batch_members_known`/`batch_size_*`/`areas` carry the batch-session
// receipts and the claim's recorded source-area labels; and
// `experiment_arms` tallies the recorded (ab, arm) experiment cells —
// so a cohort's merge rate pooling one executor, one repo, batched
// work or an experiment's mixed arms reads the recorded mix beside
// it. `passk_known`/`passk_mean` carry the eval lane-scores
// projection's standing passPowK the outcome fold already joined as
// `o.passk` — the (lane, model) pair's pass^k score, recorded only
// when both halves resolved and the projection was healthy — so a
// cohort's merge rate resting on pairs the offline suite scored high
// reads the eval context beside it (inputs.evidence.eval reports the
// projection's own health). Advisory context only — none of it feeds
// the weight. Each
// cohort also tallies the recorded execution provenance the outcome
// fold already joined — the same per-group figures
// router.weight-proposals carries: `node_outcomes_known`/
// `node_verdicts` and `session_pool_outcomes_known`/
// `session_pool_verdicts` tally the node runner's
// `phm-node-runner.v1` and the session pool's
// `fleet.session-pool.v1` finish verdicts over every member outcome
// (node-pack and pooled work produces artifacts or queue result
// references rather than pull requests, so a recorded verdict means
// the job reached its merge verdict through another path after that
// attempt — the tallies show how much of the cohort's held-merge
// evidence survived off-pool execution), and
// `recovery_children_known`/`recovery_reasons`/
// `spawned_recovery_known` tally the claude_recovery respawn links —
// the spawned children's recorded causes and the parents that
// provably earned a respawn — so a cohort whose merge rate rests
// partly on respawned retries reads the recorded provenance beside
// it. Advisory only — none of it feeds the weight. Each
// cohort also carries `market_view_known` and a `market_view` block
// over the market's recorded lane view the outcome fold already
// joined — the newest route_decision row's `ranking_inputs` entry for
// the lane that ran (the lane_view() snapshot choose() sorted the
// eligible lanes on at decision time): per-signal coverage and means
// for the derived `utilization` ratio, `empty_rate`, `yield_rate` and
// `latency_s`, plus top-eight `postures`/`cost_classes` label tallies.
// The join requires the outcome's standing lane, so every view in a
// cohort describes that cohort's own lane — a merge rate built on
// lanes the market read as saturated, slow or costly reads
// differently than one built on lanes it read as free. The same
// per-group figures router.weight-proposals carries, advisory only —
// none of it feeds the weight. A second market block,
// `market_decisions`, tallies the same newest route_decision's verdict
// detail the hinted/overridden/diverged counts summarize — the
// chosen-lane agree/diverge/none split, the preferred-lane, override-
// code, reason-code and per-lane rejection tallies — the same
// per-group figures router.weight-proposals' market_decisions_*,
// market_lane_*, market_lanes, market_preferred*, market_override_*,
// market_reason* and market_rejected* evidence reports, so a cohort's
// merge rate resting on hinted, overridden or off-market arrivals
// reads the market's recorded routing intent beside it. Advisory
// only — none of it feeds the weight. Each cohort also tallies the
// recorded attempt-identity evidence the outcome fold already joined
// — the same per-group figures router.weight-proposals carries,
// folded here over every member outcome: `task_hash_known`/
// `task_hash_repeat_jobs`, `prompt_hash_known`/`prompt_hash_repeat_jobs`
// and `rebase_hash_known`/`rebase_hash_repeat_jobs` count the members
// carrying each launch_precheck digest and the subset whose digest at
// least one other member also recorded, while `base_sha_known` counts
// members carrying the upstream base object id — a qualifier of the
// identity, never an identity of its own, so it tallies coverage only
// and never repeats. The same recorded identity carried by two
// members is the fleet's dedupe machinery (the empty gate's
// task_empty_repeat_24h count, the prompt and rebase-request caps)
// failing to keep one task to one attempt, so a cohort's merge_rate
// computed over repeat members double-counts the same work — the
// same repeat signal foldAttemptIdentityOutcomes tallies fleet-wide,
// scoped to the cohort. Batch members' batch_claim/task_outcome rows
// carry no identity spread, so a job claimed only through its batch
// session reads null — a recorded floor, never a guessed identity.
// Advisory only — none of it feeds the weight. Each cohort also
// tallies the dispatch claim's own lane-move record the outcome fold
// already joined — the launch-side sibling of the market_decisions
// block, the same per-group figures router.weight-proposals carries:
// `claimed_known` counts members whose retained window still carries
// a claim/batch_claim receipt (on-hint claims included — the coverage
// `lane_overrides_known`/`lane_blocked_known` cannot express),
// `lane_overrides_known`/`lane_override_reasons` count the members
// whose newest claim left its hinted lane and tally the recorded
// reason codes (`resource_fit`/`unknown_preference`/
// `preferred_lane_fallback`/`batch_session` and kin),
// `lane_hints_known`/`lane_hints` keep the override cohort's recorded
// left-lane coverage and labels (the market's preferred_lane on solo
// claims, the member's own lane on batch_claim rows — which lanes'
// hinted work the cohort absorbed, the launch-fidelity half the
// market-side preferred_lanes tally cannot show), and
// `lane_blocked_known`/`lane_blocked_reasons` count the members whose
// claim recorded a non-empty `lane_hint_blocked_by` and tally the
// refused preferred lane's blocking codes, each member once per
// distinct code — a recorded empty list (the market's "nothing
// blocked it" verdict) and batch_claim rows' absent field stay out,
// the same gate the sibling applies. The decision row says what the
// market chose; the claim row says what dispatch actually did, and a
// later hysteresis release, batch move or lane change can
// legitimately diverge — so a cohort's merge rate built partly on
// rerouted work reads the recorded move mix beside it. Advisory
// only — none of it feeds the weight. Each cohort also tallies the
// recorded lifecycle phase durations the outcome fold already joined
// — the same per-group figures router.weight-proposals carries as its
// ttm/queue_wait/ci_wall/publish_wait evidence, folded here over
// every member outcome: `phase_times_known` counts members carrying
// at least one recorded phase figure and `phase_times` keeps each
// signal's own coverage and mean — `queue_wait` the jobs-ledger
// arrival → first-dispatch admission wait, `publish_wait` the
// finish → publish station wait, `ci_wall` the exactly-one-pair CI
// check wall and `ttm` the standing merge verdict's recorded
// opened-to-merged seconds (the fold keeps it only on a merge
// verdict, so its coverage is the merged subset, never a non-merge
// row's stale figure). A cohort whose merge rate rests on work that
// sat hours in queue, waited on a behind publish station or burned
// long CI walls reads the recorded phase mix beside `mean_wall_s`'s
// run figure — the same dose evidence phase-times-outcomes bands
// fleet-wide, scoped to the cohort. Advisory only — none of it
// feeds the weight; the block is null when no member recorded a
// phase figure, never zero-filled. Each cohort also reports
// `shadow_known` and a `shadow` block over the member outcomes whose
// job id joined a recorded route.shadow.v1 advisory evaluation —
// dispatchd's deferred replay of the class-failure-avoidance policy
// on the same route request the live lane answered
// (metrics/route.shadow.jsonl, the journal buildShadowPolicyReport
// folds fleet-wide): `supported` counts members whose evaluation had
// enough same-class outcome evidence for the policy to form a pick,
// `disagreed` counts members whose recorded pick differed from the
// live lane, `lanes` tallies the recorded shadow_lane picks and
// `statuses` the recorded support_status vocabulary — the count
// reads "the fleet's own failure-avoidance replay would have
// rerouted this work" beside the cohort's merge-rate inputs. The
// join is tune's own bounded-tail read (inputs.route_shadow reports
// its state, sibling to inputs.work_market — the outcome fold does
// not read this ledger), newest record per job under the sibling
// report's repo guard. Advisory only — the journal is observational
// by contract and none of it feeds the weight. The report also
// carries the
// fleet controller's recorded lane-quality verdicts the caller
// supplies through `controllerQuality` — the same
// queue/fleet-controller.json route.quality.v1 read
// router.weight-proposals reports: the report-level
// `controller_quality_state`/`controller_quality`/
// `controller_quality_invalid_rows` fields carry the read's health
// and newest-per-lane receipt list, and each cohort's
// `controller_quality` joins the verdict standing on its own lane.
// Unlike the per-outcome tallies this is lane-level state, not
// member evidence — every cohort on one lane carries the same
// verdict, a lane with no recorded verdict reads null, and a
// degraded or absent read leaves every cohort null while the
// report state says which. Advisory only — the verdict is the
// controller's own post-merge quality assessment beside the
// cohort's merge-rate inputs, so a proposed weight running
// against a live quality_adjustment reads the tension, and it
// never feeds the weight.

export const ROUTER_TUNE_REPORT_SCHEMA = 'router.tune.report.v1';
// The journal's identity lives in weights-journal.ts — a leaf module the
// shadow-eval reader can import without pulling this file into the Tier-1
// authority closure. Re-exported here so existing `from './tune.js'`
// consumers keep working.
export {
  ROUTER_WEIGHTS_LEDGER_LIMIT, ROUTER_WEIGHTS_RELATIVE, ROUTER_WEIGHTS_SCHEMA,
} from './weights-journal.js';
export const ROUTER_TUNE_DEFAULT_MIN_SAMPLE = 5;
export const ROUTER_TUNE_DEFAULT_MAX_SHIFT = 0.1;

export interface RouterWeightProposal {
  schema: typeof ROUTER_WEIGHTS_SCHEMA;
  work_class: string | null;
  lane: string;
  /** Bounded multiplier vs the work-class pool merge rate; 1.0 means at pool rate. */
  weight: number;
  /** Resolved outcomes (merged known true or false) behind the proposal. */
  evidence_n: number;
  updated_at: string;
}

export type RouterTuneStatus =
  | 'proposed'
  | 'insufficient-evidence'
  | 'zero-pool-merge-rate';

/**
 * The recorded host resource readings one evidence family contributes —
 * dispatchd's launch receipts (`launch_vitals`, jobs.jsonl `launch`
 * rows' mem_free_pct/swap_gb) or the slot-throttle detector's pool
 * receipts (`pool_vitals`, jobs.jsonl `pool` rows' mem_free_pct/swap_gb).
 * Coverage and means stay per-signal: a receipt that recorded only one
 * reading, or a null/malformed value, drops that signal without
 * touching the other. `pressured` counts member outcomes whose recorded
 * vitals crossed a MEMORY_GUARD severe leg — free percentage under
 * `lowFreePct` or swap over `swapBackstopGb`, the same lines the
 * launch-pressure backlog's pressured cohort and router.weight-proposals
 * apply — once per member however many legs breach. Advisory context
 * like every sibling block, never the weight.
 */
export interface RouterTuneHostVitals {
  /** Member outcomes whose standing receipt recorded a usable mem_free_pct. */
  mem_free_known: number;
  /** Mean recorded mem_free_pct over mem_free_known; null when mem_free_known is 0. */
  mem_free_pct_mean: number | null;
  /** Member outcomes whose standing receipt recorded a swap_gb figure. */
  swap_known: number;
  /** Mean recorded swap_gb over swap_known; null when swap_known is 0. */
  swap_gb_mean: number | null;
  /** Member outcomes whose recorded vitals crossed a MEMORY_GUARD severe leg. */
  pressured: number;
}

export interface RouterTuneCohort {
  work_class: string | null;
  lane: string;
  attempts: number;
  /** Outcomes whose merge state is recorded (the evidence basis); includes recorded reverts. */
  resolved: number;
  /** Resolved outcomes whose merge held — merged with no recorded revert. */
  merged: number;
  /** Resolved outcomes whose recorded merge was reverted — known evidence, never held. */
  reverted: number;
  pending: number;
  /**
   * Member outcomes whose standing work-market route_decision recorded a
   * declared lane hint (`market_preferred` non-null). Coverage count over
   * the cohort's attempts, not a rate — a hint is the job's own request,
   * so a high count marks evidence the market did not freely choose.
   */
  hinted: number;
  /**
   * Member outcomes whose standing route_decision recorded an override
   * reason (`market_override` non-null — the market moved off the recorded
   * hint or preference). Same coverage-count rule as `hinted`.
   */
  overridden: number;
  /**
   * Member outcomes whose running lane (`o.lane`) differs from the
   * decision's recorded chosen lane (`market_lane`), both recorded. The
   * market picked a different executor than the one that produced the
   * outcome — hysteresis, batch moves and lane changes legitimately
   * diverge, so this counts decision-vs-launch fidelity, never a defect.
   */
  diverged: number;
  /**
   * Member outcomes whose newest work-market `route_decision` named the
   * job — any of the decision verdict fields the outcome fold joined
   * (`market_lane`/`market_preferred`/`market_override`/`market_reasons`/
   * `market_rejected`) recorded. A decision whose every field failed to
   * parse is indistinguishable from none and stays uncounted, the same
   * gate router.weight-proposals' `market_decisions_known` applies.
   * `market_decisions` carries the decision's detail the hinted/
   * overridden/diverged counts only summarize: the chosen-lane split
   * (`lane_known`/`lane_agree`/`lane_diverge`/`lane_none` and the
   * `lanes` tally), the declared-hint and override-code tallies
   * (`preferred_lanes`/`override_reasons` — `hinted`/`overridden` stay
   * the coverage counts), the decision `reason_codes` tallies and the
   * per-lane `rejected_lanes` codes behind a no-lane verdict. The same
   * per-group figures router.weight-proposals reports, folded here over
   * every member outcome. Advisory only — none of it feeds the weight.
   * The block is null when no member recorded a decision, never
   * zero-filled.
   */
  market_decisions_known: number;
  market_decisions: {
    /** Member outcomes whose decision recorded a chosen lane. */
    lane_known: number;
    /**
     * Member outcomes whose recorded running lane (`o.lane`) equals the
     * decision's chosen lane. Members attributed through the
     * chosen-lane fallback recorded no running lane, so they hold
     * `lane_known` coverage without an agree/diverge verdict — the same
     * recorded-lane gate `diverged` applies.
     */
    lane_agree: number;
    /**
     * Member outcomes whose recorded running lane differs from the
     * chosen lane — the same count the cohort's top-level `diverged`
     * reports.
     */
    lane_diverge: number;
    /** Member outcomes whose decision named the job but chose no lane. */
    lane_none: number;
    /** Recorded chosen-lane tallies; null when none recorded. */
    lanes: { lane: string; jobs: number }[] | null;
    /**
     * Recorded preferred-lane tallies — the lane hints the market
     * evaluated; `hinted` is the coverage count. Null when no member
     * recorded a hint.
     */
    preferred_lanes: { lane: string; jobs: number }[] | null;
    /**
     * Recorded override-code tallies — the market's reason for picking
     * off-preference; `overridden` is the coverage count. Null when no
     * member recorded an override.
     */
    override_reasons: { reason: string; jobs: number }[] | null;
    /** Member outcomes whose decision recorded non-empty `reason_codes`. */
    reasons_known: number;
    /** Recorded decision reason-code tallies; null when none recorded. */
    reasons: { reason: string; jobs: number }[] | null;
    /** Member outcomes whose decision recorded per-lane rejections. */
    rejected_known: number;
    /**
     * Recorded rejection-code tallies — each member contributes each
     * distinct code once however many lanes rejected it for it; null
     * when no member recorded rejections.
     */
    rejected_reasons: { reason: string; jobs: number }[] | null;
  } | null;
  /**
   * Member outcomes carrying the market's recorded lane view — the
   * newest route_decision row's `ranking_inputs` entry for the lane
   * that ran, joined by the outcome fold as `o.market_view`: the
   * lane_view() snapshot choose() sorted the eligible lanes on at
   * decision time (utilization, empty_rate, yield_rate, latency_s,
   * cost_class and posture, plus the quota-window signals
   * advisory_utilization, deadline_lead_s and
   * spend_down_projected_unused_pct this block does not tally).
   * Because the join requires the outcome's
   * standing lane, every view in a cohort describes that cohort's own
   * lane — the block reads what the market itself saw of the executor
   * behind the cohort's merge evidence: a rate built on lanes the
   * market read as saturated, slow or costly reads differently than
   * one built on lanes it read as free. `market_view` keeps each
   * signal's own coverage and mean — `utilization` is the market's own
   * derived running/max(1, target) ratio — and tallies the recorded
   * `posture`/`cost_class` labels, largest first; a view whose entry
   * parsed without a figure counts toward `market_view_known` but no
   * signal cell. The same per-group figures router.weight-proposals
   * carries, folded here per (work_class, lane) cohort. Advisory only
   * — none of it feeds the weight. The block is null when no member
   * recorded a view, never zero-filled.
   */
  market_view_known: number;
  market_view: {
    /** Member outcomes whose view recorded a utilization figure. */
    utilization_known: number;
    /** Mean recorded utilization; null when none recorded. */
    utilization_mean: number | null;
    /** Member outcomes whose view recorded an empty_rate figure. */
    empty_rate_known: number;
    /** Mean recorded empty_rate; null when none recorded. */
    empty_rate_mean: number | null;
    /** Member outcomes whose view recorded a yield_rate figure. */
    yield_rate_known: number;
    /** Mean recorded yield_rate; null when none recorded. */
    yield_rate_mean: number | null;
    /** Member outcomes whose view recorded a latency_s figure. */
    latency_known: number;
    /** Mean recorded latency seconds; null when none recorded. */
    latency_s_mean: number | null;
    /** Recorded posture label tallies; null when none recorded. */
    postures: { posture: string; jobs: number }[] | null;
    /** Recorded cost_class label tallies; null when none recorded. */
    cost_classes: { cost_class: string; jobs: number }[] | null;
  } | null;
  merge_rate: number | null;
  pool_resolved: number;
  pool_merge_rate: number | null;
  ci_first_pass_rate: number | null;
  /** Mean recorded cost over held-merge outcomes with a known cost; null when none. */
  cost_per_merged_usd: number | null;
  mean_wall_s: number | null;
  /**
   * Member outcomes carrying at least one recorded lifecycle phase
   * duration — the outcome fold's `queue_wait_s`/`publish_wait_s`/
   * `ci_wall_s`/`ttm_s` boundary-pair and merge-verdict figures, the
   * same per-group evidence router.weight-proposals reports as its
   * ttm/queue_wait/ci_wall/publish_wait means. `phase_times` keeps
   * each signal's own coverage and mean over the same members:
   * `queue_wait` the jobs-ledger arrival → first-dispatch admission
   * wait (earliest dispatch minus the latest arrival at or before it,
   * so a requeue's later arrivals never move it), `publish_wait` the
   * finish → publish station wait, `ci_wall` the exactly-one
   * `ci_start`/`ci_complete` pair's check wall and `ttm` the standing
   * merge verdict's recorded opened-to-merged seconds — the fold
   * keeps `ttm_s` only on a merge verdict, so its coverage is the
   * cohort's merged subset, never a non-merge row's stale figure.
   * Each `*_known` counts members whose standing figure for that
   * phase is non-null and each `*_mean` the mean recorded seconds
   * over it — null when nothing recorded that figure, never a zeroed
   * duration and never another phase's seconds. Where `mean_wall_s`
   * reports the run's own wall, this block reports the waits and
   * check walls around it: a cohort whose merges sat hours in queue,
   * waited on a behind publish station or burned long CI walls reads
   * the recorded phase mix beside its merge rate. Advisory only —
   * none of it feeds the weight. The block is null when no member
   * recorded a phase figure, never zero-filled.
   */
  phase_times_known: number;
  phase_times: {
    /** Member outcomes whose standing queue-admission wait recorded seconds. */
    queue_wait_known: number;
    /** Mean recorded queue_wait_s over queue_wait_known; null when none recorded. */
    queue_wait_s_mean: number | null;
    /** Member outcomes whose standing publish-station wait recorded seconds. */
    publish_wait_known: number;
    /** Mean recorded publish_wait_s over publish_wait_known; null when none recorded. */
    publish_wait_s_mean: number | null;
    /** Member outcomes whose standing CI boundary pair recorded seconds. */
    ci_wall_known: number;
    /** Mean recorded ci_wall_s over ci_wall_known; null when none recorded. */
    ci_wall_s_mean: number | null;
    /** Member outcomes whose standing merge verdict recorded opened-to-merged seconds. */
    ttm_known: number;
    /** Mean recorded ttm_s over ttm_known; null when none recorded. */
    ttm_s_mean: number | null;
  } | null;
  /**
   * Member outcomes carrying a joined cross_review verdict — the standing
   * PR's newest recorded cross-model review verdict the outcome fold
   * joined. Advisory context like router.weight-proposals' evidence
   * block: the verdict mix describes the review the cohort's PRs drew,
   * never the weight.
   */
  cross_review_known: number;
  /** Newest recorded cross-review verdict counts across those outcomes; null when none recorded. */
  cross_review: { approve: number; reject: number; failed: number; skipped: number } | null;
  /** Member outcomes carrying a joined review_load observation. */
  review_load_known: number;
  /**
   * Newest recorded Devin review-gate observation tallies across those
   * outcomes — `triggered`/`refused` gate-state counts plus the mean
   * journaled devin-bot findings count over the observations that
   * recorded one (`findings_mean` null when every joined observation's
   * fetch failed or refused). Advisory producer-side load context like
   * cross_review: how much automated review the cohort's PRs attracted,
   * never what became of the findings and never the weight.
   */
  review_load: { triggered: number; refused: number; findings_mean: number | null } | null;
  /**
   * Verdict evidence recorded on the cohort's member outcomes that
   * produced no held merge — closed, reverted or still unresolved
   * (`o.merged !== true || o.reverted === true`). The merge-rate inputs
   * say how often the cohort held; this block says what the rest
   * recorded — the same advisory context router.weight-proposals' unknown
   * cohort carries. `outcomes` is the member count the block covers (the
   * cohort's attempts minus its held merges); the verdict counts are
   * honest zeros when the fold ran and no member carried the verdict.
   * Each tally is the recorded label's job count, largest first, capped
   * at eight entries; a label vocabulary no member recorded reports
   * null, never an empty guess. `empty_tags` tallies the fleet's
   * recorded post-hoc empty-job triage — the `job.empty-tag.v1` rows
   * `phm jobs empty --record` and the daemon's empty-tag-sync append to
   * metrics/empty-tags.jsonl — so an empty finish reads with its
   * recorded cause (work already on master, quota exhausted, blocked on
   * a missing tool, genuinely no change needed, or the fleet's own
   * unknown) beside the finish row's `empty_class` classification, the
   * same `unknown_empty_tags` tally router.weight-proposals carries.
   * The launch-decision verdicts carry
   * their recorded reasons beside the counts — `skip_reasons`,
   * `defer_reasons` and `noop_reasons` tally the standing decline's
   * `skip_reason` (or `code:<skip_code>` for a gate-code-only decline),
   * the keep-queued `defer_reason` and the terminal no-op `noop_reason`
   * under the same keys the sibling's unknown_skip_reasons,
   * unknown_defer_reasons and unknown_noop_reasons tallies apply, with
   * 'unlabeled' marking a verdict row that recorded no bounded reason
   * so the tallies still reconcile with the verdict counts. The
   * verdict-detail counts and tallies complete the sibling's unknown
   * cohort the same way — `publish_inferred` counts members whose
   * standing publish verdict was a reaper-inferred empty (the
   * sibling's `unknown_publish_inferred`), `defer_covered`/`noop_covered`
   * count the keep-queued defers and terminal no-ops whose standing
   * verdict cited a non-self covering attempt (the sibling's
   * `unknown_defer_covered`/`unknown_noop_covered`), and
   * `handoff_lanes`/`handoff_targets` tally the advisory's recorded
   * lane and target beside `handoff_triggers` (the sibling's
   * `unknown_handoff_lanes`/`unknown_handoff_targets`), and
   * `provider_wall_patterns`/`provider_wall_lanes` tally the hold
   * receipt's recorded pattern signature and held lane beside
   * `provider_wall_triggers` (the sibling's
   * `unknown_provider_wall_patterns`/`unknown_provider_wall_lanes`),
   * and `market` carries the market's recorded routing verdict on
   * the same members — the sibling's `unknown_market_*` cluster:
   * decision coverage, reason-code and per-lane rejection tallies,
   * the chosen-lane agree/diverge split, declared hints and override
   * codes — and `merge_queue` carries the merge-events queue evidence
   * the outcome fold joined for the same members' standing PRs — the
   * sibling's `unknown_merge_queue_*` cluster: evidence coverage,
   * blocked reasons, failed and required-failed check observations,
   * the checks-passed boundary verdict, conflicts, retries and
   * recuts. Advisory only — none of it feeds the weight.
   */
  non_held: {
    /** Member outcomes with no held merge. */
    outcomes: number;
    /** Member outcomes whose finish verdict recorded an empty diff. */
    empty: number;
    /** Member outcomes whose finish verdict recorded a nonzero exit. */
    nonzero_exit: number;
    /** Member outcomes whose launch decision declined the work. */
    skipped: number;
    /** Member outcomes the fleet kept queued for a covering attempt or bounded retry. */
    deferred: number;
    /** Member outcomes the fleet resolved as a terminal no-op. */
    noop: number;
    /** Member outcomes carrying a confirmed autobackoff provider-wall hold. */
    provider_walls: number;
    /**
     * Member outcomes whose standing publish verdict was a reaper-inferred
     * empty — `publish_inferred === true`, the `inferred: true` tag
     * reap-one.sh puts on RESULT EMPTY lines it inferred through the 12.1
     * heuristic rather than measuring (the flag joins only alongside a
     * recognized `publish_class`, so this count never exceeds the
     * `publish_classes` coverage). It splits the block's publish verdicts
     * into inferred — weaker — and measured evidence, the same
     * `unknown_publish_inferred` count router.weight-proposals carries.
     */
    publish_inferred: number;
    /**
     * Member outcomes whose standing keep-queued defer verdict cited a
     * covering attempt — `defer_repeat_of` non-null and naming a job other
     * than the outcome's own (`active-attempt` self-defers are the job's
     * own in-flight attempt, excluded the same way the sibling's
     * foldCoverOutcomes `self_links` rule excludes them). The cite is the
     * dedupe machinery's recorded answer to "why was this kept queued" —
     * another attempt already covers the work — so defers resting on real
     * covers read differently than ones citing nothing. The same
     * `unknown_defer_covered` count router.weight-proposals carries.
     */
    defer_covered: number;
    /**
     * Member outcomes whose standing terminal no-op verdict cited a
     * covering attempt — `noop_repeat_of` non-null and naming a job other
     * than the outcome's own, the same non-self rule `defer_covered`
     * keeps. The cite is the recut/admission machinery's recorded cover —
     * the prior attempt the no-op resolved against. The same
     * `unknown_noop_covered` count router.weight-proposals carries.
     */
    noop_covered: number;
    /** Recorded failure_class tallies; null when none recorded. */
    failure_classes: { failure_class: string; jobs: number }[] | null;
    /** Recorded empty_class tallies; null when none recorded. */
    empty_classes: { empty_class: string; jobs: number }[] | null;
    /**
     * Recorded empty-tag tallies — the fleet's post-hoc `job.empty-tag.v1`
     * triage of each member's empty finish (metrics/empty-tags.jsonl, the
     * closed already_done/pool_cap/blocked/no_change_needed/unknown
     * vocabulary), so an empty finish reads with its recorded cause
     * instead of only the finish row's bare empty flag. Null when no
     * member recorded a tag.
     */
    empty_tags: { tag: string; jobs: number }[] | null;
    /** Recorded batch-member task_outcome tallies; null when none recorded. */
    task_outcomes: { task_outcome: string; jobs: number }[] | null;
    /** Recorded publish-station publish_class tallies; null when none recorded. */
    publish_classes: { publish_class: string; jobs: number }[] | null;
    /** Recorded session-handoff advisory trigger tallies; null when none recorded. */
    handoff_triggers: { trigger: string; jobs: number }[] | null;
    /**
     * Recorded session-handoff advisory lane tallies — the advisory's own
     * `lane` in the bounded lane-id shape, the lane the provider-wall
     * verdict was recorded against. The `handoff_triggers` trigger and
     * these two complete the advisory's recorded triple (trigger, lane,
     * target) the sibling's `unknown_handoff_lanes`/`unknown_handoff_targets`
     * tallies apply; a rate-limit advisory records no target and tallies
     * only lane. Null when no member recorded a lane.
     */
    handoff_lanes: { lane: string; jobs: number }[] | null;
    /**
     * Recorded session-handoff advisory target-lane tallies — the
     * advisory's `target` when the producer recorded one (the market's
     * chosen lane on quota-exhausted verdicts; the rate-limit producer
     * records none). Null when no member recorded a target.
     */
    handoff_targets: { target: string; jobs: number }[] | null;
    /** Recorded confirmed provider-wall hold triggers; null when none recorded. */
    provider_wall_triggers: { trigger: string; jobs: number }[] | null;
    /**
     * Recorded provider-wall pattern tallies — the `autobackoff_hold`
     * receipt's `pattern` signature verbatim in the bounded label
     * shape (`claude_usage_limit`, `devin_weekly_quota`,
     * `codex_auth_failure`, ...): finer than the derived trigger
     * family, it names which provider wall fired — a
     * `claude_usage_limit` hold and a `devin_weekly_quota` hold are
     * different capacity answers under the same `usage-limit`
     * family — and a producer-side pattern outside the mirrored
     * trigger tables still tallies here with no trigger cell, the
     * same `unknown_provider_wall_patterns` tally the sibling
     * carries. Null when no member recorded a pattern — never
     * zero-filled.
     */
    provider_wall_patterns: { pattern: string; jobs: number }[] | null;
    /**
     * Recorded provider-wall lane tallies — the held lane each
     * `autobackoff_hold` receipt named in the bounded lane-id shape
     * (`provider_wall_lane`): usually the job's own lane but the
     * recorded hold lane, which can differ when the job moved lanes —
     * the same `unknown_provider_wall_lanes` tally the sibling
     * carries. Null when no member recorded a lane — never
     * zero-filled.
     */
    provider_wall_lanes: { lane: string; jobs: number }[] | null;
    /** Recorded slot-throttle pool_kind tallies; null when none recorded. */
    pool_kinds: { kind: string; jobs: number }[] | null;
    /**
     * Recorded skip-gate decline reasons behind `skipped` — the standing
     * decline's `skip_reason`, or `code:<skip_code>` when the verdict row
     * recorded only an integer gate code, or 'unlabeled' when it carried
     * no bounded reason. Null when no member recorded a decline.
     */
    skip_reasons: { reason: string; jobs: number }[] | null;
    /**
     * Recorded keep-queued deferral reasons behind `deferred` — the
     * standing defer row's `defer_reason`, or 'unlabeled' when it
     * carried no bounded reason. Null when no member recorded a
     * deferral.
     */
    defer_reasons: { reason: string; jobs: number }[] | null;
    /**
     * Recorded terminal no-op reasons behind `noop` — the standing
     * empty-family row's `noop_reason`, or 'unlabeled' when it carried
     * no bounded reason. Null when no member recorded a no-op verdict.
     */
    noop_reasons: { reason: string; jobs: number }[] | null;
    /**
     * The market's recorded routing verdict on the cohort's non-held
     * members — the same newest `route_decision` fields the
     * `market_decisions` block tallies over every member, scoped to
     * the members that produced no held merge: the sibling
     * router.weight-proposals `unknown_market_*` cluster folded per
     * cohort. `decisions_known` counts the members whose newest
     * decision named the job (any recorded `market_lane`/
     * `market_preferred`/`market_override`/`market_reasons`/
     * `market_rejected` field — a decision whose every field failed
     * to parse stays uncounted, the same gate `market_decisions`
     * applies). `reasons_known`/`reasons` tally the decision
     * `reason_codes` over the members that recorded a non-empty list;
     * `rejected` counts members whose decision recorded a non-empty
     * per-lane `rejected_lanes` list and `rejected_reasons` tallies
     * the distinct recorded rejection codes — each member contributes
     * each code once however many lanes rejected it for it.
     * `lanes_known`/`lanes` tally the recorded chosen lanes and
     * `lane_agree`/`lane_diverge` split them against the member's
     * recorded running lane under the same recorded-lane gate
     * `market_decisions` applies — members attributed through the
     * chosen-lane fallback recorded no running lane, so they hold
     * `lanes_known` coverage without an agree/diverge verdict.
     * `preferred_known`/`preferred` tally the declared lane hints and
     * `overrides`/`override_reasons` count the members whose decision
     * recorded an override verdict and tally its codes. This is
     * queue-side routing-intent context like the sibling's: it names
     * where the market sent the cohort's unexplained work and why —
     * `no_runnable_lane`/`global_admission` read as capacity-blocked,
     * `preferred_lane`/`healthy_capacity` as routable-and-waiting —
     * and never feeds the weight. The block is null when no non-held
     * member recorded a decision, never zero-filled; inside it each
     * tally stays null when that signal recorded nothing.
     */
    market: {
      /** Non-held members whose newest route_decision named the job. */
      decisions_known: number;
      /** Non-held members whose decision recorded a non-empty reason_codes list. */
      reasons_known: number;
      /** Recorded decision reason-code tallies; null when none recorded. */
      reasons: { reason: string; jobs: number }[] | null;
      /** Non-held members whose decision recorded a non-empty per-lane rejection list. */
      rejected: number;
      /** Recorded rejection-code tallies; null when none recorded. */
      rejected_reasons: { reason: string; jobs: number }[] | null;
      /** Non-held members whose decision recorded a chosen lane. */
      lanes_known: number;
      /** Recorded chosen-lane tallies; null when none recorded. */
      lanes: { lane: string; jobs: number }[] | null;
      /**
       * Of `lanes_known`, members whose recorded running lane equals
       * the decision's chosen lane — the same recorded-lane gate
       * `market_decisions`' `lane_agree` applies.
       */
      lane_agree: number;
      /** Of `lanes_known`, members whose recorded running lane differs from the chosen lane. */
      lane_diverge: number;
      /** Non-held members whose decision recorded a declared lane hint. */
      preferred_known: number;
      /** Recorded preferred-lane tallies; null when none recorded. */
      preferred: { lane: string; jobs: number }[] | null;
      /** Non-held members whose decision recorded an override verdict. */
      overrides: number;
      /** Recorded override-code tallies; null when none recorded. */
      override_reasons: { reason: string; jobs: number }[] | null;
    } | null;
    /**
     * The merge-events queue evidence the outcome fold joined for the
     * cohort's non-held members' standing PRs — the same `merge_queue`
     * fields the cohort-level block tallies over every member, scoped
     * to the members that produced no held merge: the sibling
     * router.weight-proposals `unknown_merge_queue_*` cluster folded
     * per cohort. `known` counts the members whose standing PR carried
     * at least one recorded merge-events observation (the outcome
     * fold's `merge_queue !== null` gate); `blocked` counts members
     * whose PR recorded at least one `blocked` reason and
     * `blocked_reasons` tallies the distinct recorded blocker codes —
     * each member contributes each reason once however many blocked
     * rows recorded it, largest first. `check_failures`,
     * `required_check_failures` (the merge-blocking `required: true`
     * subset), `checks_passed` (the observer's all-required-green
     * boundary verdict), `conflicts`, `retries` and `recuts` count
     * members whose PR recorded at least one of each signal. This is
     * queue-side post-publish context like the sibling's: it names
     * what the merge queue was doing with the cohort's unexplained
     * work while its merge verdict stayed unheld — a PR blocked on
     * `required_checks` or conflicted reads differently than one that
     * saw no events — and never feeds the weight. The block is null
     * when no non-held member recorded merge-queue evidence, never
     * zero-filled; inside it each tally stays null when that signal
     * recorded nothing.
     */
    merge_queue: {
      /** Non-held members whose standing PR recorded merge-queue evidence. */
      known: number;
      /** Non-held members whose PR recorded at least one blocked reason. */
      blocked: number;
      /** Recorded blocked-reason tallies; null when none recorded. */
      blocked_reasons: { reason: string; jobs: number }[] | null;
      /** Non-held members whose PR recorded at least one failed check observation. */
      check_failures: number;
      /** Non-held members whose PR recorded a merge-blocking (`required: true`) check failure. */
      required_check_failures: number;
      /** Non-held members whose PR recorded the `checks_passed` boundary verdict. */
      checks_passed: number;
      /** Non-held members whose PR recorded at least one merge conflict. */
      conflicts: number;
      /** Non-held members whose PR recorded at least one merge-retry request. */
      retries: number;
      /** Non-held members whose PR recorded at least one recut request. */
      recuts: number;
    } | null;
  };
  /**
   * The provider-environment evidence families `non_held` tallies —
   * the session-handoff advisory (`handoff_*`), the confirmed
   * autobackoff provider-wall hold (`provider_wall_*`) and the
   * slot-throttle pool detection (`pool_kind`) — recorded on the
   * cohort's HELD merges (`o.merged === true && o.reverted !==
   * true`, the complement of the non_held gate). Those three joins
   * are attempt evidence the outcome fold keeps newest-recognized-
   * wins: a later merge verdict never clears them, so a held merge
   * can carry a recorded wall, handoff or throttle detection that
   * the non_held block structurally cannot see — and the cohort's
   * merge_rate rests on exactly those held merges. This block is the
   * held-side complement the sibling router.weight-proposals' known
   * cohort already reports (`handoff_known`/`provider_wall_known`/
   * `pool_known` over resolved outcomes): `handoffs_known`,
   * `provider_walls_known` and `pool_throttles_known` count the held
   * members carrying each family under the same gates the sibling
   * and non_held apply — a handoff advisory's recorded trigger, a
   * hold receipt's bounded pattern id (trigger and lane tally only
   * inside their recorded values, so an out-of-table pattern still
   * counts toward `provider_walls_known` with no trigger cell) and
   * a pool receipt's closed-vocabulary kind — while the tallies keep
   * the same label detail non_held carries: handoff trigger/lane/
   * target, wall trigger/pattern/lane and pool kind, largest first.
   * Every member is counted once per family across the two blocks —
   * held merges here, everything else in `non_held` — so the pair
   * partitions the cohort's provider-environment evidence with no
   * overlap. A cohort whose held-merge rate rests on work that hit
   * provider walls, session handoffs or throttle detections reads
   * the recorded mix beside it instead of reporting none. Advisory
   * only — none of it feeds the weight. The block is null when no
   * held member recorded any of the three families, never
   * zero-filled; inside it each family's `*_known` stays an honest
   * count and each tally null when that family recorded nothing.
   */
  held_environment: {
    /** Held-merge members carrying a session-handoff advisory trigger. */
    handoffs_known: number;
    /** Recorded handoff trigger tallies; null when none recorded. */
    handoff_triggers: { trigger: string; jobs: number }[] | null;
    /** Recorded handoff lane tallies; null when none recorded. */
    handoff_lanes: { lane: string; jobs: number }[] | null;
    /** Recorded handoff target-lane tallies; null when none recorded. */
    handoff_targets: { target: string; jobs: number }[] | null;
    /** Held-merge members carrying a confirmed autobackoff provider-wall hold. */
    provider_walls_known: number;
    /** Recorded provider-wall trigger tallies; null when none recorded. */
    provider_wall_triggers: { trigger: string; jobs: number }[] | null;
    /** Recorded provider-wall pattern tallies; null when none recorded. */
    provider_wall_patterns: { pattern: string; jobs: number }[] | null;
    /** Recorded provider-wall held-lane tallies; null when none recorded. */
    provider_wall_lanes: { lane: string; jobs: number }[] | null;
    /** Held-merge members carrying a slot-throttle pool detection. */
    pool_throttles_known: number;
    /** Recorded pool_kind tallies; null when none recorded. */
    pool_kinds: { kind: string; jobs: number }[] | null;
  } | null;
  /**
   * Member outcomes carrying recorded merge-queue evidence — the
   * merge-events.jsonl observations the outcome fold joined as
   * `merge_queue` for the job's standing PR. `merge_queue` tallies the
   * cohort's post-publish queue friction: `blocked` counts members whose
   * PR recorded at least one blocked reason and `blocked_reasons`
   * tallies the distinct recorded blocker codes over the same cohort —
   * each member contributes each reason once, largest first — while
   * `check_failures`, `required_check_failures` (the merge-blocking
   * `required: true` subset), `checks_passed` (the observer's
   * all-required-green boundary verdict), `conflicts`, `retries` and
   * `recuts` count members whose PR recorded at least one of each. The
   * same advisory context router.weight-proposals carries: a cohort's
   * held-merge rate resting on queue-blocked or check-failed PRs shows
   * the recorded mix behind its merge latency — never the weight. The
   * block is null when no member recorded merge-queue evidence, never
   * zero-filled.
   */
  merge_queue_known: number;
  merge_queue: {
    /** Member outcomes whose PR recorded at least one blocked reason. */
    blocked: number;
    /** Distinct recorded blocked-reason tallies; null when none recorded. */
    blocked_reasons: { reason: string; jobs: number }[] | null;
    /** Member outcomes whose PR recorded at least one failed check observation. */
    check_failures: number;
    /** Member outcomes whose PR recorded a merge-blocking (`required: true`) check failure. */
    required_check_failures: number;
    /** Member outcomes whose PR recorded the `checks_passed` boundary verdict. */
    checks_passed: number;
    /** Member outcomes whose PR recorded at least one merge conflict. */
    conflicts: number;
    /** Member outcomes whose PR recorded at least one merge-retry request. */
    retries: number;
    /** Member outcomes whose PR recorded at least one recut request. */
    recuts: number;
  } | null;
  /**
   * Member outcomes carrying joined red-master incident evidence — the
   * merge pipeline's recorded post-merge breakage for each member's
   * standing PR, joined by the outcome fold from
   * metrics/red-master.jsonl. `red_master.unresolved` counts members
   * whose recorded incident still had no fix at report time and
   * `minutes_to_fix_mean` the mean recorded detection→fix span over the
   * resolved incidents — null when none resolved, never a zeroed
   * figure. The same advisory context router.weight-proposals carries:
   * a cohort's held-merge rate resting on PRs that observably broke the
   * default branch shows the recorded breakage mix — never the weight.
   * The block is null when no member recorded red-master evidence,
   * never zero-filled.
   */
  red_master_known: number;
  red_master: {
    /** Member outcomes whose recorded incident still had no fix at report time. */
    unresolved: number;
    /** Mean recorded detection→fix minutes over resolved incidents; null when none resolved. */
    minutes_to_fix_mean: number | null;
  } | null;
  /**
   * Member outcomes carrying the fleet's recorded classified launch-death
   * receipt — dispatchd's `launch_failed` rows the outcome fold joined as
   * `launch_fail_reason`/`launch_fail_class`/`launch_fail_action`/
   * `launch_fail_attempt`. The fold keeps the newest recognized row and a
   * later successful launch does not supersede it, so a resolved member
   * still carries the recorded death of an earlier attempt — launch churn
   * the cohort's held-merge tally otherwise hides: a cohort whose merges
   * each burned recorded launch failures reads differently than one built
   * on first-try launches. The block is the same advisory context
   * router.weight-proposals carries: `reasons`/`classes`/`actions` tally
   * the recorded reason, retryability class and retry/give_up action over
   * the same members, largest first — class and action join only inside
   * their closed vocabularies, so a receipt missing either contributes
   * its reason alone — and `attempt_known`/`attempt_mean` keep the
   * receipt's recorded cumulative failure count under the job+prompt key
   * as coverage and mean, the retry-depth figure (null when no receipt
   * recorded one, never a zeroed depth). Advisory only — none of it
   * feeds the weight. The block is null when no member recorded
   * launch-failure evidence, never zero-filled.
   */
  launch_failures_known: number;
  launch_failures: {
    /** Distinct recorded launch_failed reason tallies; null when none recorded. */
    reasons: { reason: string; jobs: number }[] | null;
    /** Distinct recorded launch_failed class tallies; null when none recorded. */
    classes: { class: string; jobs: number }[] | null;
    /** Distinct recorded launch_failed action tallies; null when none recorded. */
    actions: { action: string; jobs: number }[] | null;
    /** Member outcomes whose receipt recorded a cumulative attempt count. */
    attempt_known: number;
    /** Mean recorded cumulative attempt count; null when none recorded. */
    attempt_mean: number | null;
  } | null;
  /**
   * Member outcomes carrying recorded dupcheck-gate evidence — the
   * `queue.dupcheck-event.v1` rows the outcome fold joined as
   * `dupcheck_action`/`dupcheck_confidence`/`dupcheck_tag` from
   * metrics/dupcheck.jsonl: the pre-launch duplicate screen's standing
   * skip/warn/launch decision (with its recorded confidence) and the
   * post-hoc `already_done` outcome confirmations. `dupcheck` tallies
   * the standing decision words and outcome tags over the same
   * members, largest first — a cohort whose held-merge evidence ran
   * under warn decisions or whose empties the gate confirmed
   * already_done reads differently than one the gate passed clean.
   * The join keeps the newest recognized decision and the newest
   * recognized tag independently, so a warn decision and an
   * already_done confirmation stand together on one member. The same
   * per-group figures router.weight-proposals carries as
   * `dupcheck_known`/`dupcheck_actions`/`dupcheck_tags`, folded here
   * per (work_class, lane) cohort over every member outcome — held
   * merges included, since the gate verdict is launch-side evidence
   * about the attempt, not the merge's. Advisory only — none of it
   * feeds the weight. The block is null when no member recorded
   * dupcheck evidence, never zero-filled.
   */
  dupcheck_known: number;
  dupcheck: {
    /** Distinct recorded gate-decision tallies; null when none recorded. */
    actions: { action: string; jobs: number }[] | null;
    /** Distinct recorded outcome-tag tallies; null when none recorded. */
    tags: { tag: string; jobs: number }[] | null;
  } | null;
  /**
   * Member outcomes carrying the fleet's recorded first-minute launch
   * probe — launch-cost.jsonl's fleet.launch-cost.v1 rows the outcome
   * fold joined as `launch_cost_status`/`launch_peak_processes`/
   * `launch_mean_cpu_pct`/`launch_peak_cpu_pct`: the per-attempt
   * process/CPU measurement the contrib/mac/launch_cost.py producer
   * appends, the only per-attempt resource-cost evidence subscription
   * lanes record. `launch_probe` is null when no member recorded a
   * probe verdict. Advisory only — none of it feeds the weight.
   */
  launch_probe_known: number;
  launch_probe: {
    /** Member outcomes whose joined probe row recorded a 'measured' full-window status. */
    measured: number;
    /** Member outcomes whose probe recorded a peak process count. */
    peak_processes_known: number;
    /** Mean recorded peak process count; null when none recorded. */
    peak_processes_mean: number | null;
    /** Member outcomes whose probe recorded a mean CPU figure. */
    mean_cpu_pct_known: number;
    /** Mean recorded mean-CPU percent of one core; null when none recorded. */
    mean_cpu_pct_mean: number | null;
    /** Member outcomes whose probe recorded a peak CPU figure. */
    peak_cpu_pct_known: number;
    /** Mean recorded peak CPU percent of one core; null when none recorded. */
    peak_cpu_pct_mean: number | null;
  } | null;
  /**
   * Member outcomes whose standing dispatch claim recorded host resource
   * readings — dispatchd's `launch` receipts joined as
   * `launch_mem_free_pct`/`launch_swap_gb`: the fleet's own memory_pressure
   * free percentage and vm.swapusage figure stamped on the tick that
   * dispatched the job, the dispatch-time environment behind the cohort's
   * merge evidence. The newest launch row stands and a later unmeasured
   * launch clears an earlier posture, so the block describes the last
   * recorded dispatch, never an average over attempts. Lanes whose work
   * runs off this machine and batch members (whose wrapper owns the
   * launch row) keep both null — coverage, never a guessed posture. The
   * block is null when no member recorded launch vitals, never
   * zero-filled. Advisory only — never the weight.
   */
  launch_vitals_known: number;
  launch_vitals: RouterTuneHostVitals | null;
  /**
   * Member outcomes whose standing slot-throttle receipt recorded host
   * resource readings — dispatchd's `pool` rows joined as
   * `pool_mem_free_pct`/`pool_swap_gb`: the scanning tick's host reading
   * at provider-limit detection time, detection-time environment beside
   * the pool kind. Like the launch vitals the readings join only inside
   * the producer's bounded shapes and a receipt that recorded no vitals
   * contributes kind evidence but no coverage here. The block is null
   * when no member recorded pool vitals, never zero-filled. Advisory
   * only — never the weight.
   */
  pool_vitals_known: number;
  pool_vitals: RouterTuneHostVitals | null;
  /**
   * Member outcomes carrying at least one recorded resource-consumption
   * signal — the finish row's usage block (`tokens_total` and its
   * `tokens_in`/`tokens_out`/`tokens_cache_read`/`tokens_cache_write`
   * breakdown, `acus`, the `usage_missing` capture-gap label), the
   * cost-projection joins (`pool_pct_used`, `modeled_cost_usd`) and
   * the finish row's diff metrics (`diff_files`/`diff_lines`) the
   * outcome fold already carries. `usage` keeps each signal's own
   * coverage and mean in its own unit — tokens, ACU, subscription
   * percentage points, modeled USD, files and lines never sum or
   * average together — plus the token mix's share means under the
   * sibling fold's validity rule. This is the per-cohort "what the
   * work consumed and produced" evidence `cost_per_merged_usd`
   * cannot show: that figure covers only `cost_usd`-recording lanes,
   * while subscription lanes' consumption evidence is exactly these
   * fields. The same per-group figures router.weight-proposals
   * carries, folded here over every member outcome (resolved or
   * not). Advisory only — none of it feeds the weight. The block is
   * null when no member recorded a consumption signal, never
   * zero-filled.
   */
  usage_known: number;
  usage: {
    /** Member outcomes whose finish row recorded a tokens_total. */
    tokens_known: number;
    /** Mean recorded tokens_total; null when none recorded. */
    tokens_total_mean: number | null;
    /**
     * Member outcomes carrying a complete recorded token breakdown —
     * all four of tokens_in/out/cache_read/cache_write non-null and
     * non-negative against a positive tokens_total with
     * cache_read + cache_write <= tokens_in, the same validity rule
     * the token-mix outcome fold applies. The four share means each
     * divide by this count: fresh input is tokens_in minus the cache
     * figures, so cache reads bill at a fraction of fresh input on
     * the metered lanes and two cohorts' equal token totals can be
     * very different effective costs — a group whose jobs recorded
     * only tokens_total contributes tokens_known coverage but no mix
     * evidence.
     */
    token_mix_known: number;
    /** Mean fresh-input share over token_mix_known; null when none recorded. */
    token_fresh_input_share_mean: number | null;
    /** Mean cache-read share over token_mix_known; null when none recorded. */
    token_cache_read_share_mean: number | null;
    /** Mean cache-write share over token_mix_known; null when none recorded. */
    token_cache_write_share_mean: number | null;
    /** Mean output share over token_mix_known; null when none recorded. */
    token_output_share_mean: number | null;
    /**
     * Member outcomes whose finish row recorded `acus` — the Devin
     * lane's billed ACU spend, the only cost evidence subscription
     * lanes record. A different unit than every other figure in the
     * block: the means never mix.
     */
    acus_known: number;
    /** Mean recorded acus; null when none recorded. */
    acus_mean: number | null;
    /**
     * Member outcomes whose reward-signal row recorded
     * `cost.pctUsedDelta` — the subscription-pool percentage points
     * the job consumed, bounded to [0, 100]. The only per-job
     * subscription-quota cost figure: subscription lanes record no
     * cost_usd and acus covers only the Devin lane.
     */
    pool_pct_used_known: number;
    /** Mean recorded pool_pct_used; null when none recorded. */
    pool_pct_used_mean: number | null;
    /**
     * Member outcomes whose job-cost-model.jsonl rows summed a
     * modeled USD estimate — the ops-side cost projection's per-job
     * figure, subscription lanes' only per-job dollar estimate (the
     * metered lane's realSpendUsd duplicates cost_usd and is never
     * joined). A modeled estimate, never billed spend.
     */
    modeled_cost_known: number;
    /** Mean recorded modeled_cost_usd; null when none recorded. */
    modeled_cost_usd_mean: number | null;
    /**
     * Member outcomes whose finish row recorded a `usage_missing`
     * capture-gap label — finishes whose usage stayed unknowable,
     * with the ledger's own devin-/claude-/tokens-line- reason. A
     * coverage count only: it marks how much of the cohort's usage
     * evidence is absent by record, and the reason tally lives at
     * set level like the sibling's.
     */
    usage_missing_known: number;
    /** Member outcomes whose finish row recorded a diff_files count. */
    diff_files_known: number;
    /** Mean recorded diff_files; null when none recorded — untracked files leave the total unmeasurable. */
    diff_files_mean: number | null;
    /** Member outcomes whose finish row recorded a diff_lines count. */
    diff_lines_known: number;
    /** Mean recorded diff_lines; null when none recorded. */
    diff_lines_mean: number | null;
  } | null;
  /**
   * Member outcomes carrying a recorded `usage_source` — the finish
   * row's usage measurement-path label the outcome fold joined
   * (`devin-sessions-db`, `claude-result-json`, `tokens-line`): which
   * recorded path supplied the job's usage figures. `usage_sources`
   * tallies the recorded labels over the same members, largest first,
   * capped at eight — the same per-group figures
   * router.weight-proposals carries as `usage_sources`, folded here
   * per (work_class, lane) cohort over every member outcome (resolved
   * or not, the cohort's attempts), so a cohort whose consumption
   * evidence arrived mostly through the fallback path reads
   * differently than one measured first-hand. Independent of
   * `usage_missing_known`: the source names where the fleet looked,
   * the missing label names why a total stayed unknowable, and one
   * outcome can carry both. Null when no member recorded a source —
   * never zero-filled. Advisory only — never the weight.
   */
  usage_sources_known: number;
  usage_sources: { usage_source: string; jobs: number }[] | null;
  /**
   * Member outcomes carrying the eval lane-scores projection's
   * standing pass^k score — `o.passk`, the (lane, model) pair's
   * `passPowK` from the latest published `eval.lane-scores.v1`
   * projection the outcome fold joined through `laneScoreLookup`.
   * The score joins only when the member recorded both a lane and a
   * model, the projection read healthy, the pair was not ambiguous
   * and the row's own pass^k was a finite number — a missing or
   * degraded projection, an unlisted or ambiguous pair and a null
   * row score all leave `passk` null, so `passk_known` reads the
   * coverage the eval evidence actually reached and
   * `inputs.evidence.eval` reports the projection's own health.
   * `passk_mean` is the mean recorded score over `passk_known`,
   * null when none recorded — never a zeroed score. The same
   * per-group figures router.weight-proposals carries as
   * `passk_known`/`passk_mean`, folded here over every member
   * outcome (resolved or not, the cohort's attempts): the score is
   * a standing pair snapshot applied to the whole retained window,
   * not a per-attempt measurement, so a cohort's merge rate built on
   * pairs the offline suite scored high reads the eval context
   * beside it — advisory context that never feeds the weight.
   */
  passk_known: number;
  /** Mean recorded passk over passk_known; null when none recorded. */
  passk_mean: number | null;
  /**
   * Member outcomes carrying a recorded `repo` — the bounded repo
   * label the outcome fold joined (a bare fleet name or `owner/repo`
   * pair, newest recognized value wins). `repos` tallies the recorded
   * labels over the same members, largest first, capped at eight —
   * the repo mix behind the cohort's merge figure shows here as
   * advisory context, the same per-group tally router.weight-proposals
   * carries. Null when no member recorded a repo — never zero-filled.
   * Advisory only — never the weight.
   */
  repos_known: number;
  repos: { repo: string; jobs: number }[] | null;
  /**
   * Member outcomes carrying the node runner's recorded execution
   * verdict — the `phm-node-runner.v1` finish rows the outcome fold
   * joined as `node_outcome`: the offloaded node-pack job's terminal
   * verdict (`succeeded`/`fenced`/`failed`). Node-pack jobs produce
   * result artifacts, not pull requests, so a recorded verdict here
   * means the job reached its merge verdict through another path
   * after a node attempt — the tally shows how much of the cohort's
   * held-merge evidence survived node-pool execution.
   * `node_verdicts` tallies the recorded verdict words over the same
   * members, largest first — the same per-group figures
   * router.weight-proposals carries as `node_outcomes_known`/
   * `node_verdicts`, folded here per (work_class, lane) cohort over
   * every member outcome. Advisory only — never the weight;
   * `node_verdicts` is null when no member recorded a verdict,
   * never zero-filled.
   */
  node_outcomes_known: number;
  node_verdicts: { verdict: string; jobs: number }[] | null;
  /**
   * Member outcomes carrying the session pool's recorded execution
   * verdict — the `fleet.session-pool.v1` finish rows the outcome
   * fold joined as `session_pool_outcome`: the pooled node-queue
   * job's terminal verdict (`completed`/`lease-expiry`). Pooled tasks
   * produce queue result references, not pull requests, so a recorded
   * verdict here means the job reached its merge verdict through
   * another path after a pool attempt — the tally shows how much of
   * the cohort's held-merge evidence survived session-pool execution,
   * the sibling of `node_verdicts`. `session_pool_verdicts` tallies
   * the recorded verdict words over the same members, largest first —
   * the same per-group figures router.weight-proposals carries as
   * `session_pool_outcomes_known`/`session_pool_verdicts`, folded here
   * per (work_class, lane) cohort over every member outcome. Advisory
   * only — never the weight; `session_pool_verdicts` is null when no
   * member recorded a verdict, never zero-filled.
   */
  session_pool_outcomes_known: number;
  session_pool_verdicts: { verdict: string; jobs: number }[] | null;
  /**
   * Member outcomes carrying the fleet's recorded claude-recovery
   * spawn link — jobs.jsonl `claude_recovery` rows the outcome fold
   * joined as `recovery_parent`/`recovery_reason` on the spawned
   * `-CR1` child and `spawned_recovery`/`spawned_recovery_child` on
   * the parent: the dispatcher's measured exit-1/empty respawn
   * verdict. `recovery_children_known` counts the cohort's recovery
   * children — retries whose merge evidence rests on a second
   * attempt, so a cohort's held-merge rate built partly on respawns
   * reads differently than one built on first attempts —
   * `recovery_reasons` tallies the recorded spawn causes over the
   * same children (a child whose link recorded no usable cause counts
   * toward `recovery_children_known` but no reason cell), largest
   * first, and `spawned_recovery_known` counts the cohort's parents
   * that provably earned a respawn. The same per-group figures
   * router.weight-proposals carries as `recovery_children_known`/
   * `recovery_reasons`/`spawned_recovery_known`, folded here per
   * (work_class, lane) cohort over every member outcome. Advisory
   * provenance like every other evidence field — never the weight;
   * `recovery_reasons` is null when no member recorded a spawn link,
   * never zero-filled.
   */
  recovery_children_known: number;
  recovery_reasons: { reason: string; jobs: number }[] | null;
  spawned_recovery_known: number;
  /**
   * Member outcomes carrying a recorded executor `model` — the launch
   * label the job's rows stamped, joined newest-explicit-wins like
   * lane. Values over 128 chars are skipped, never truncated into a
   * misleading cell — the same bound router.weight-proposals applies,
   * since the fold joins model/tier as free trimmed strings. `models`
   * tallies the recorded labels, largest first: the cohort's merge
   * rate pools every model the lane ran, so a rate carried by one
   * executor reads differently than one spread across the roster.
   * Null when no member recorded a model — never zero-filled.
   * Advisory only — never the weight.
   */
  models_known: number;
  models: { model: string; jobs: number }[] | null;
  /**
   * Member outcomes carrying a recorded queue `tier` — the scope
   * budget the job launched under, joined newest-explicit-wins like
   * model under the same 128-char bound. `tiers` tallies the recorded
   * labels, largest first: a cohort mixing frontier-scope runs with
   * fast-tier work reads differently than a single-tier one. Null
   * when no member recorded a tier — never zero-filled. Advisory
   * only — never the weight.
   */
  tiers_known: number;
  tiers: { tier: string; jobs: number }[] | null;
  /**
   * Member outcomes carrying a recorded `sublane` — dispatchd's
   * broker-share marker (the SUBLANE claude:fable word stamped on
   * claude-lane jobs). `sublanes` tallies the recorded labels,
   * largest first: a fable row's `model` field carries the lane's
   * configured launch label rather than the model that ran, so the
   * sublane word is the only recorded marker of which pool share
   * produced the merge. Null when no member recorded a sublane —
   * never zero-filled. Advisory only — never the weight.
   */
  sublanes_known: number;
  sublanes: { sublane: string; jobs: number }[] | null;
  /**
   * Member outcomes carrying a recorded batch-session receipt —
   * `batch` is the shared RQ-BATCH-* session id the member's
   * batch_claim/task_outcome rows or finish bundle link recorded (a
   * later solo claim or unbundled finish clears it). Batch members
   * share one session and end through the task_outcome word rather
   * than a per-member finish row, so a cohort's merge rate built
   * partly on batched work reads differently than one built on solo
   * dispatches. `batch_members_known` counts members with a standing
   * batch receipt; `batch_size_known`/`batch_size_mean` keep the
   * session's recorded member count as coverage and mean over the
   * subset whose session rows survived the retained tail — null mean
   * when none recorded, never a guessed size. `areas_known`/`areas`
   * tally the batch claim's recorded source-area labels — the code
   * surface the cohort's batched merges touched — over the same
   * members, largest first; solo claims record no area, so the count
   * never exceeds the batched share. All stay zero/null when no
   * member recorded batch evidence — never zero-filled. Advisory
   * only — never the weight.
   */
  batch_members_known: number;
  batch_size_known: number;
  batch_size_mean: number | null;
  areas_known: number;
  areas: { area: string; jobs: number }[] | null;
  /**
   * Member outcomes carrying a recorded experiment label — `ab`/`arm`,
   * the router-queue line's A/B experiment tag and arm name
   * dispatchd's metric() stamps on every jobs.jsonl row, joined
   * newest-recognized-wins in the bounded job-tag shape. An
   * experiment's arms are the comparison the fleet actually runs, so
   * a cohort pooling control and treatment reads differently than a
   * single-arm one: `experiment_arms` tallies the recorded (ab, arm)
   * cells, jobs descending then ab/arm ascending, capped at eight —
   * the same honest key foldExperimentArms and
   * router.weight-proposals use, a missing half staying null. Null
   * when no member recorded a label — never zero-filled. Advisory
   * only — never the weight.
   */
  experiment_arms_known: number;
  experiment_arms: { ab: string | null; arm: string | null; jobs: number }[] | null;
  /**
   * Member outcomes carrying each recorded attempt-identity digest —
   * `task_hash`/`prompt_hash`/`rebase_hash`/`base_sha`, the
   * launch_precheck digests dispatchd's claim_identity spreads onto
   * claim and empty-gate skipped_empty rows, joined newest-
   * recognized-wins in the bounded hex shapes (exactly 64 hex chars
   * for the sha256 digests, 40-64 for the base object id). The
   * digests tally per digest so the same recorded identity carried
   * by two members — a re-cut or retried task the dedupe machinery
   * failed to keep to one attempt — reads as the repeat share it is:
   * each `*_known` counts the members carrying that digest and each
   * `*_repeat_jobs` counts the members whose digest at least one
   * other member also recorded, the same "identity carried by more
   * than one outcome" repeat foldAttemptIdentityOutcomes tallies
   * fleet-wide, scoped to the cohort — so a merge_rate computed over
   * repeat members visibly double-counts the same work.
   * `task_hash` names the normalized task text alone (job id, attrs,
   * case and whitespace excluded) — stable across recuts, lanes and
   * retry bases, the empty gate's task_empty_repeat_24h key;
   * `prompt_hash` is the whole prompt file's sha256; `base_sha` is
   * the upstream base object id the identity was computed against —
   * a qualifier of the identity, not an identity of its own, so it
   * tallies coverage only and never repeats. Batch members'
   * batch_claim/task_outcome rows carry no identity spread, so a job
   * claimed only through its batch session reads null — a recorded
   * floor, never a guessed identity. The same per-group figures
   * router.weight-proposals carries, folded here over every member
   * outcome (resolved or not, the cohort's attempts). Advisory only
   * — none of it feeds the weight. Every count is a real measurement
   * over the retained window — 0 means no member recorded that
   * digest, not missing evidence.
   */
  task_hash_known: number;
  task_hash_repeat_jobs: number;
  prompt_hash_known: number;
  prompt_hash_repeat_jobs: number;
  rebase_hash_known: number;
  rebase_hash_repeat_jobs: number;
  base_sha_known: number;
  /**
   * Member outcomes whose retained window still carries the dispatch
   * claim receipt — `claimed === true` on the outcome fold's
   * claim/batch_claim join: dispatchd's claim metric is the fleet's
   * dispatch-side claim evidence, sticky-true like `model` so a later
   * claim re-affirms it and rows of every other event never clear it.
   * The flag is the claim evidence `lane_overrides_known`/
   * `lane_blocked_known` cannot express: those join only when the
   * launch left its hinted lane, while an on-hint claim leaves both
   * null yet still claims the job — so the count measures how much of
   * the cohort's merge evidence provably came through a recorded
   * dispatch claim rather than market attribution alone. The same
   * per-group figure router.weight-proposals carries, folded here
   * over every member outcome (resolved or not, the cohort's
   * attempts). `claimed === false` reads as no claim row surviving
   * the retained tail — a coverage floor, never counted — so 0 is a
   * real measurement over the retained window. Advisory only — none
   * of it feeds the weight.
   */
  claimed_known: number;
  /**
   * Member outcomes whose standing dispatch claim recorded a lane
   * override — `lane_override` non-null, the launch record that the
   * newest claim/batch_claim row left the job's hinted lane for the
   * recorded reason (`resource_fit`/`unknown_preference`/
   * `preferred_lane_fallback` on solo claims, the literal
   * `batch_session` when a batch member moved lanes with its
   * session, or whatever bounded code a producer wrote). This is the
   * claim-side sibling of the market-side `overridden`/`market_
   * decisions.override_reasons` tallies: the market's route_decision
   * says what the market chose, the claim row says what dispatch
   * actually did — a later hysteresis release, batch move or lane
   * change can legitimately diverge from the market's pick, so the
   * two record different evidence. `lane_override_reasons` tallies
   * the recorded reason codes over the same members, largest first,
   * capped at eight — the same per-group figures
   * router.weight-proposals carries as `lane_overrides_known`/
   * `lane_override_reasons`, folded here over every member outcome.
   * A lane absorbing fallback work shows its off-hint share here, so
   * a merge rate built partly on rerouted jobs reads differently
   * than one built on preferred assignments. Null when no member
   * recorded an override — never zero-filled. Advisory only — none
   * of it feeds the weight.
   */
  lane_overrides_known: number;
  lane_override_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Member outcomes whose standing override claim also recorded the
   * lane it left — `lane_hint` non-null, the pair the outcome fold
   * joins newest-claim-stands: the market's `preferred_lane` on solo
   * claims, the batch member's own lane on `batch_claim` rows. The
   * count is a coverage subset of `lane_overrides_known` — an
   * override reason without a recorded hint still joins with
   * `lane_hint` null — matching the `hinted` coverage count
   * foldLaneOverrideOutcomes keeps per reason cell. `lane_hints`
   * tallies the recorded left-lane labels over the same members,
   * largest first, capped at eight: which lanes' hinted work this
   * cohort absorbed through recorded overrides — the launch-fidelity
   * half the market-side `preferred_lanes` tally cannot show, since
   * a claim may leave a lane the market never preferred (a batch
   * session move) or stay on a lane the market preferred. Null when
   * no member recorded a left-lane — never zero-filled. Advisory
   * only — none of it feeds the weight.
   */
  lane_hints_known: number;
  lane_hints: { lane: string; jobs: number }[] | null;
  /**
   * Member outcomes whose standing claim recorded a non-empty
   * `lane_hint_blocked_by` — the rejected preferred lane's recorded
   * `reason_codes` the claim spread from the market's route_decision
   * (`quota_exhausted`, `saturated`, `held`, `provider_backoff`,
   * `hysteresis_*`, `cost_class_*`, `unavailable`, `lower_rank` and
   * kin). A recorded empty list (`[]` — the market's "nothing
   * blocked it" verdict: the preferred lane was unknown to the
   * market or merely outranked rather than rejected) and `batch_claim`
   * rows, which never carry the field, count in
   * `lane_overrides_known` but not here — the same gate
   * router.weight-proposals' `lane_blocked_known` applies.
   * `lane_blocked_reasons` tallies the recorded blocking codes over
   * the same members — each member contributes each distinct code
   * once however the claim's list overlaps, the same rule the
   * sibling's `market_rejected_reasons` keeps — largest first,
   * capped at eight, so a cohort whose off-hint work kept bouncing
   * off capacity or rank shows the recorded blocking mix behind its
   * routing. Null when no member recorded blocking codes — never
   * zero-filled. Advisory only — none of it feeds the weight.
   */
  lane_blocked_known: number;
  lane_blocked_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Member outcomes whose job id joined a recorded route.shadow.v1
   * advisory evaluation — dispatchd's deferred replay of the
   * class-failure-avoidance policy on the same route request the live
   * lane answered (metrics/route.shadow.jsonl), the journal
   * buildShadowPolicyReport folds fleet-wide. `shadow` is the same
   * advisory context scoped to the cohort: `supported` counts members
   * whose evaluation had enough same-class outcome evidence for the
   * policy to form a pick, `disagreed` counts members whose recorded
   * pick differed from the live lane — the count reads "the fleet's
   * own failure-avoidance replay would have rerouted this work"
   * beside the cohort's merge-rate inputs — `lanes` tallies the
   * recorded shadow_lane picks, largest first, and `statuses` tallies
   * the recorded support_status vocabulary so insufficient_support
   * and no_candidates coverage reads apart from real picks. The join
   * is the sibling report's: newest record per job, repo-guarded — an
   * outcome whose recorded repo differs from the evaluation's never
   * joins. Advisory only — the journal is observational by contract
   * (dispatched:false, the promotion gate requires prospective
   * matched evidence) and none of it feeds the weight. The block is
   * null when no member recorded a shadow evaluation, never
   * zero-filled.
   */
  shadow_known: number;
  shadow: {
    /** Member outcomes whose joined evaluation reported support_status 'supported'. */
    supported: number;
    /** Member outcomes whose joined evaluation's recorded pick differed from the live lane. */
    disagreed: number;
    /** Recorded shadow_lane tallies; null when none recorded. */
    lanes: { lane: string; jobs: number }[] | null;
    /** Recorded support_status tallies; null when none recorded. */
    statuses: { status: string; jobs: number }[] | null;
  } | null;
  /**
   * The fleet controller's newest recorded lane-quality verdict for this
   * cohort's lane — the `route.quality.v1` receipt dispatchd's fleet
   * controller persists in `queue/fleet-controller.json` (post-merge
   * quality score, weight `from`→`to`, reason and mode), joined from the
   * caller-supplied `controllerQuality` read — the same evidence
   * `phm fleet router-weights` reports per lane. Unlike the per-outcome
   * tallies this is standing lane-level state, not member evidence:
   * every cohort on one lane carries the same verdict, a lane with no
   * recorded verdict reads null, and a report built without the read
   * (or with a degraded one) reads null too — the report-level
   * `controller_quality_state` tells the three apart. Advisory only —
   * the verdict is the controller's own post-merge quality assessment
   * beside the cohort's merge-rate inputs, so a proposed weight that
   * runs against a live `quality_adjustment` reads the tension instead
   * of hiding it, and it never feeds the weight.
   */
  controller_quality: ControllerQualityReceipt | null;
  weight: number | null;
  status: RouterTuneStatus;
}

export interface RouterTuneApplied {
  path: string;
  appended: number;
  deduplicated: number;
  /** Ledger state observed before appending; 'read' enables dedupe. */
  prior_state: LedgerReadState;
}

export interface RouterTuneReport {
  schema: typeof ROUTER_TUNE_REPORT_SCHEMA;
  advisory: true;
  generated_at: string;
  runs_dir: string;
  parameters: { min_sample: number; max_shift: number };
  inputs: {
    outcomes: {
      state: LedgerReadState;
      path: string;
      outcomes: number;
      malformed_rows: number;
      unattached_rows: number;
      ambiguous_urls: number;
      /** True when the jobs ledger exceeded the retained tail: every count covers only the newest bytes. */
      truncated: boolean;
    };
    work_market: {
      state: Exclude<LedgerReadState, 'too-large'>;
      path: string;
      route_decision_rows: number;
      /** True when the market ledger exceeded the retained tail: joins cover only the newest bytes. */
      truncated: boolean;
    };
    /**
     * The route.shadow.jsonl advisory-evaluation read behind each
     * cohort's `shadow` block — tune's own bounded-tail join, sibling
     * to inputs.work_market (the outcome fold does not read this
     * ledger). Anything but 'read' means no cohort joined shadow
     * evidence, so a null `shadow` block marks absent coverage, never
     * a recorded zero; `truncated` marks a cut tail whose joins cover
     * only the newest bytes.
     */
    route_shadow: {
      state: Exclude<LedgerReadState, 'too-large'>;
      path: string;
      shadow_rows: number;
      truncated: boolean;
    };
    /**
     * Health of every side ledger the router.outcome.v1 fold joined behind
     * the cohort tallies — the same per-source states the sibling
     * router.weight-proposals, weight-replay and eval-dataset reports
     * surface. Anything but 'read'/'healthy' means that evidence source
     * joined nothing, so a cohort tally reading 0 marks absent coverage,
     * never a recorded zero; `truncated` marks a bounded-tail cut, so
     * joined evidence covers only the newest bytes. inputs.outcomes and
     * inputs.work_market already report the jobs ledger and tune's own
     * route_decision fallback read; `market` is the outcome fold's own
     * work-market join health — a separate read of the same file that fed
     * the market_* outcome fields behind hinted, overridden and diverged.
     */
    evidence: {
      /** eval.lane-scores.v1 projection health behind passk joins — a whole-file read, so no truncated flag. */
      eval: RouterOutcomeRead['eval_state'];
      spend: { state: RouterOutcomeRead['spend_state']; truncated: boolean };
      market: { state: RouterOutcomeRead['market_state']; truncated: boolean };
      empty_tags: { state: RouterOutcomeRead['empty_tag_state']; truncated: boolean };
      dupcheck: { state: RouterOutcomeRead['dupcheck_state']; truncated: boolean };
      merge_events: { state: RouterOutcomeRead['merge_events_state']; truncated: boolean };
      red_master: { state: RouterOutcomeRead['red_master_state']; truncated: boolean };
      /** revert-outcomes.jsonl health; 'too-large' means the ledger was refused whole. */
      revert_ledger: RouterOutcomeRead['revert_ledger_state'];
      /** Authority ledger verified-evidence index health behind the authority revert join. */
      authority: RouterOutcomeRead['authority_state'];
      reward: { state: RouterOutcomeRead['reward_state']; truncated: boolean };
      launch_cost: { state: RouterOutcomeRead['launch_cost_state']; truncated: boolean };
      cross_review: { state: RouterOutcomeRead['cross_review_state']; truncated: boolean };
      review_signal: { state: RouterOutcomeRead['review_signal_state']; truncated: boolean };
      job_cost: { state: RouterOutcomeRead['job_cost_state']; truncated: boolean };
    };
  };
  /** Outcomes dropped because no lane could be attributed after enrichment. */
  unattributed_outcomes: number;
  cohorts: RouterTuneCohort[];
  weights: RouterWeightProposal[];
  applied: RouterTuneApplied | null;
  /**
   * Health of the outside-PR outcome journal tail behind the community-
   * seat tallies — non-fleet PR outcomes per attributed agent
   * (community-seats.ts). 'unreported' means the caller supplied no read —
   * distinct from 'missing' (no journal yet) and the degraded states.
   * Outside PRs carry no lane or work_class, so the tallies are advisory
   * context that never enters a cohort or its weight — the same section
   * router.weight-proposals reports beside its own proposals.
   */
  community_seats_state: CommunitySeatsState | 'unreported';
  /** True when the journal tail was cut; seat counts cover the newest bytes only. */
  community_seats_truncated: boolean;
  /** Journal lines rejected by the parser; null unless state==='read'. */
  community_seats_ignored: number | null;
  /** Evidence window the seat tallies were folded under, in days; null unless state==='read'. */
  community_seats_window_days: number | null;
  /**
   * Per attributed-agent outside-PR tallies — merge verdicts, closure
   * counts and the journaled latency/review/CI/diff evidence
   * community-seats.ts folds (community_seats_coverage carries the newest
   * scan receipt's journaled `at` plus source/revert-ledger state). Null unless
   * community_seats_state==='read'; an empty array then means no outside
   * merges or closures were journaled inside the window, a real
   * measurement.
   */
  community_seats: CommunitySeatOutcome[] | null;
  /**
   * Per-area community outcome tallies over the same in-window
   * submission cohort — the journaled `areas` labels folded by
   * `foldCommunityAreas`. Null unless community_seats_state==='read';
   * advisory context only — outside PRs carry no lane or work_class, so
   * area cells never enter a cohort or its weight.
   */
  community_seats_areas: CommunityAreaTally | null;
  /**
   * Newest scan receipt's coverage fields — gh source state, revert-ledger
   * state and degraded/partial repo reads. Null when no scan row parsed or
   * the journal was not read; the tallies then carry no coverage context.
   */
  community_seats_coverage: CommunitySeatsCoverage | null;
  /**
   * Health of the fleet controller's lane-quality state file
   * (`queue/fleet-controller.json` `quality_receipts`, see
   * controller-quality.ts). 'unreported' means the caller supplied no
   * read — distinct from 'missing' (no state file yet) and the degraded
   * states. The verdicts are standing lane-level state joined onto each
   * cohort's `controller_quality` field by lane; they never enter a
   * cohort's weight.
   */
  controller_quality_state: ControllerQualityState | 'unreported';
  /**
   * The controller's newest validated `route.quality.v1` receipt per
   * lane, sorted by lane — the same list `phm fleet router-weights`
   * reports. Null unless controller_quality_state==='read'; an empty
   * array then means the controller recorded no verdicts, a real
   * measurement.
   */
  controller_quality: ControllerQualityReceipt[] | null;
  /** Receipt rows rejected by validation; null unless state==='read'. */
  controller_quality_invalid_rows: number | null;
}

export interface RouterTuneOptions {
  runsDir?: string;
  minSample?: number;
  maxShift?: number;
  /** Append deduplicated router.weights.v1 rows to metrics/router-weights.jsonl. */
  apply?: boolean;
  now?: Date;
  /**
   * Outside-PR community-seat read (`metrics/outside-pr-outcomes.jsonl`,
   * see community-seats.ts). Absent or null leaves community_seats_state
   * 'unreported' — distinct from 'missing' (no journal yet) — and the
   * seat tallies null. Advisory context only: outside PRs carry no lane
   * or work_class, so the tallies never enter a (work_class, lane)
   * cohort or its weight. The journal is independent of the jobs ledger:
   * the seats report whenever a read was supplied, even when the outcome
   * fold found no usable jobs ledger.
   */
  communitySeats?: OutsidePrCommunitySeatsRead | null;
  /**
   * Fleet-controller lane-quality read (`queue/fleet-controller.json`
   * `quality_receipts`, see controller-quality.ts). Absent or null
   * leaves controller_quality_state 'unreported' — distinct from
   * 'missing' (no state file yet) — and every cohort's
   * controller_quality null. Advisory context only: the verdicts are
   * standing per-lane state joined by lane id, never member evidence,
   * and they never feed a cohort's weight. The file is independent of
   * the jobs ledger: the verdicts report whenever a read was supplied,
   * even when the outcome fold found no usable jobs ledger.
   */
  controllerQuality?: ControllerQualityRead | null;
}

const r6 = (v: number): number => Math.round(v * 1e6) / 1e6;
const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null;

/** Top recorded label entries kept per non_held tally — the same bound router.weight-proposals applies. */
const NON_HELD_TALLY_LIMIT = 8;

/**
 * Longest recorded executor label (model/tier) kept per cohort — the
 * same 128-char bound router.weight-proposals applies. The outcome
 * fold joins model/tier as free trimmed strings, so a longer recorded
 * value is skipped here, never truncated into a misleading cell.
 */
const MAX_EXECUTOR_LABEL_CHARS = 128;

/** One recorded experiment-label cell: the (ab, arm) pair with its job count; a missing half stays null. */
interface ExperimentArmCell { ab: string | null; arm: string | null; jobs: number }

/**
 * Deterministic (ab, arm) cell order — jobs descending, then ab, then
 * arm, the same ordering foldExperimentArms and router.weight-proposals
 * apply (a missing half sorts as the empty string). The result is
 * capped at NON_HELD_TALLY_LIMIT with the largest cells kept; null
 * when no member recorded an experiment label.
 */
const rankArmCells = (cells: ReadonlyMap<string, ExperimentArmCell>): ExperimentArmCell[] | null =>
  cells.size === 0
    ? null
    : [...cells.values()]
        .sort((a, b) => b.jobs - a.jobs || (a.ab ?? '').localeCompare(b.ab ?? '') || (a.arm ?? '').localeCompare(b.arm ?? ''))
        .slice(0, NON_HELD_TALLY_LIMIT)
        .map(({ ab, arm, jobs }) => ({ ab, arm, jobs }));

/**
 * Rank a recorded-label tally into `{<field>: label, jobs}` entries,
 * largest first; null when no member recorded the label so an absent
 * vocabulary reports unknown, never an empty list.
 */
const topJobs = <K extends string>(
  map: ReadonlyMap<string, number>,
  field: K,
): Array<Record<K, string> & { jobs: number }> | null =>
  map.size === 0
    ? null
    : rankTallyEntries(map, NON_HELD_TALLY_LIMIT, (key, jobs) => ({ [field]: key, jobs }) as Record<K, string> & { jobs: number });

/**
 * Coverage and repeat figures over one recorded-identity digest map —
 * `known` is every member carrying the digest (the map's total), and
 * `repeatJobs` the members whose digest at least one other member
 * also recorded, the same "identity carried by more than one outcome"
 * repeat foldAttemptIdentityOutcomes tallies fleet-wide, scoped to
 * the cohort. The same helper router.weight-proposals applies per
 * group.
 */
const identityCoverage = (counts: ReadonlyMap<string, number>): { known: number; repeatJobs: number } => {
  let known = 0;
  let repeatJobs = 0;
  for (const n of counts.values()) {
    known += n;
    if (n >= 2) repeatJobs += n;
  }
  return { known, repeatJobs };
};

interface RouteDecision {
  work_class: string | null;
  chosen_lane: string | null;
}

/** Latest work-market.v1 route_decision per job; later rows win per field. */
function foldRouteDecisions(text: string): { decisions: Map<string, RouteDecision>; rows: number } {
  const decisions = new Map<string, RouteDecision>();
  let rows = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    if (row['schema'] !== 'work-market.v1' || row['event'] !== 'route_decision') continue;
    const job = str(row['job']);
    if (!job) continue;
    rows++;
    const prior = decisions.get(job) ?? { work_class: null, chosen_lane: null };
    decisions.set(job, {
      work_class: str(row['work_class']) ?? prior.work_class,
      chosen_lane: str(row['chosen_lane']) ?? prior.chosen_lane,
    });
  }
  return { decisions, rows };
}

/**
 * The route.shadow.v1 fields the cohort fold joins, keyed by job —
 * the class-failure-avoidance policy's advisory verdict on the same
 * route request the live lane answered (other registered policies'
 * records never join this block). `disagreed` is the sibling
 * report's recomputed verdict (both lanes recorded and differing),
 * never the stored flag; `shadow_lane` keeps only route-id-shaped
 * labels so the cohort tally never grows an unbounded cell.
 */
interface RouteShadowEval {
  disagreed: boolean;
  support_status: ShadowSupportStatus;
  shadow_lane: string | null;
  repo: string;
}

/**
 * Latest class-failure-avoidance route.shadow.v1 evaluation per job; a
 * later recognized row of that policy replaces the whole earlier
 * record, the same newest-wins rule the sibling report's outcome join
 * applies. Rows are counted only under the writer's contract — schema,
 * advisory/dispatched flags, the class-failure-avoidance policy name, a
 * route-id job and repo, the closed support_status vocabulary and
 * null-or-string lane fields — anything less is skipped, never
 * partially trusted.
 */
function foldRouteShadow(text: string): { evals: Map<string, RouteShadowEval>; rows: number } {
  const evals = new Map<string, RouteShadowEval>();
  let rows = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    if (row['schema'] !== SHADOW_POLICY_RECORD_SCHEMA || row['advisory'] !== true || row['dispatched'] !== false) continue;
    // The cohort block documents the class-failure-avoidance policy's
    // verdict on the live lane; other registered policies' records
    // (tune-weights and kin) are the shadow report's per-policy view,
    // never this join's evidence.
    if (row['policy'] !== DEFAULT_SHADOW_POLICY) continue;
    const job = str(row['job']);
    const repo = str(row['repo']);
    if (job === null || repo === null) continue;
    if (!routeIdSchema.safeParse(job).success || !routeIdSchema.safeParse(repo).success) continue;
    const support = row['support_status'];
    if (support !== 'supported' && support !== 'insufficient_support' && support !== 'no_candidates') continue;
    const live = row['live_lane'];
    const shadowLane = row['shadow_lane'];
    if ((live !== null && typeof live !== 'string') || (shadowLane !== null && typeof shadowLane !== 'string')) continue;
    evals.set(job, {
      // The sibling report's recomputed verdict: both lanes recorded and
      // differing. A no_candidates row's null shadow_lane is absent
      // evidence — the policy formed no pick — never a reroute claim.
      disagreed: live !== null && shadowLane !== null && live !== shadowLane,
      support_status: support,
      shadow_lane: typeof shadowLane === 'string' && routeIdSchema.safeParse(shadowLane).success ? shadowLane : null,
      repo,
    });
    rows++;
  }
  return { evals, rows };
}

interface CohortAcc {
  work_class: string | null;
  lane: string;
  attempts: number;
  resolved: number;
  merged: number;
  reverted: number;
  hinted: number;
  overridden: number;
  diverged: number;
  marketDecisionsKnown: number;
  marketLaneKnown: number;
  marketLaneAgree: number;
  marketLaneDiverge: number;
  marketLaneNone: number;
  marketLaneLabels: Map<string, number>;
  marketPreferredLabels: Map<string, number>;
  marketOverrideReasons: Map<string, number>;
  marketReasonsKnown: number;
  marketReasonLabels: Map<string, number>;
  marketRejectedKnown: number;
  marketRejectedReasons: Map<string, number>;
  marketViewKnown: number;
  marketViewUtilKnown: number;
  marketViewUtilSum: number;
  marketViewEmptyKnown: number;
  marketViewEmptySum: number;
  marketViewYieldKnown: number;
  marketViewYieldSum: number;
  marketViewLatencyKnown: number;
  marketViewLatencySum: number;
  marketViewPostures: Map<string, number>;
  marketViewCostClasses: Map<string, number>;
  ciKnown: number;
  ciTrue: number;
  mergedCostSum: number;
  mergedCostN: number;
  wallSum: number;
  wallN: number;
  phaseTimesKnown: number;
  queueWaitKnown: number;
  queueWaitSum: number;
  publishWaitKnown: number;
  publishWaitSum: number;
  ciWallKnown: number;
  ciWallSum: number;
  ttmKnown: number;
  ttmSum: number;
  crossReviewKnown: number;
  crossApprove: number;
  crossReject: number;
  crossFailed: number;
  crossSkipped: number;
  reviewLoadKnown: number;
  reviewLoadTriggered: number;
  reviewLoadRefused: number;
  reviewLoadFindingsKnown: number;
  reviewLoadFindingsSum: number;
  nonHeld: number;
  nonHeldEmpty: number;
  nonHeldNonzeroExit: number;
  nonHeldSkipped: number;
  nonHeldDeferred: number;
  nonHeldNoop: number;
  nonHeldProviderWalls: number;
  nonHeldPublishInferred: number;
  nonHeldDeferCovered: number;
  nonHeldNoopCovered: number;
  nonHeldFailureClasses: Map<string, number>;
  nonHeldEmptyClasses: Map<string, number>;
  nonHeldEmptyTags: Map<string, number>;
  nonHeldTaskOutcomes: Map<string, number>;
  nonHeldPublishClasses: Map<string, number>;
  nonHeldHandoffTriggers: Map<string, number>;
  nonHeldHandoffLanes: Map<string, number>;
  nonHeldHandoffTargets: Map<string, number>;
  nonHeldProviderWallTriggers: Map<string, number>;
  nonHeldProviderWallPatterns: Map<string, number>;
  nonHeldProviderWallLanes: Map<string, number>;
  nonHeldPoolKinds: Map<string, number>;
  nonHeldSkipReasons: Map<string, number>;
  nonHeldDeferReasons: Map<string, number>;
  nonHeldNoopReasons: Map<string, number>;
  nonHeldMarketDecisions: number;
  nonHeldMarketReasonsKnown: number;
  nonHeldMarketReasonLabels: Map<string, number>;
  nonHeldMarketRejected: number;
  nonHeldMarketRejectedReasons: Map<string, number>;
  nonHeldMarketLaneKnown: number;
  nonHeldMarketLaneAgree: number;
  nonHeldMarketLaneDiverge: number;
  nonHeldMarketLaneLabels: Map<string, number>;
  nonHeldMarketPreferredKnown: number;
  nonHeldMarketPreferredLabels: Map<string, number>;
  nonHeldMarketOverrides: number;
  nonHeldMarketOverrideReasons: Map<string, number>;
  nonHeldMergeQueueKnown: number;
  nonHeldMergeQueueBlocked: number;
  nonHeldMergeQueueBlockedReasons: Map<string, number>;
  nonHeldMergeQueueCheckFailures: number;
  nonHeldMergeQueueRequiredCheckFailures: number;
  nonHeldMergeQueueChecksPassed: number;
  nonHeldMergeQueueConflicts: number;
  nonHeldMergeQueueRetries: number;
  nonHeldMergeQueueRecuts: number;
  heldHandoffs: number;
  heldHandoffTriggers: Map<string, number>;
  heldHandoffLanes: Map<string, number>;
  heldHandoffTargets: Map<string, number>;
  heldProviderWalls: number;
  heldProviderWallTriggers: Map<string, number>;
  heldProviderWallPatterns: Map<string, number>;
  heldProviderWallLanes: Map<string, number>;
  heldPoolThrottles: number;
  heldPoolKinds: Map<string, number>;
  mergeQueueKnown: number;
  mergeQueueBlocked: number;
  mergeQueueBlockedReasons: Map<string, number>;
  mergeQueueCheckFailures: number;
  mergeQueueRequiredCheckFailures: number;
  mergeQueueChecksPassed: number;
  mergeQueueConflicts: number;
  mergeQueueRetries: number;
  mergeQueueRecuts: number;
  redMasterKnown: number;
  redMasterUnresolved: number;
  redMasterFixKnown: number;
  redMasterFixSum: number;
  launchFailuresKnown: number;
  launchFailReasons: Map<string, number>;
  launchFailClasses: Map<string, number>;
  launchFailActions: Map<string, number>;
  launchFailAttemptKnown: number;
  launchFailAttemptSum: number;
  dupcheckKnown: number;
  dupcheckActions: Map<string, number>;
  dupcheckTags: Map<string, number>;
  launchProbeKnown: number;
  launchProbeMeasured: number;
  launchPeakProcKnown: number;
  launchPeakProcSum: number;
  launchMeanCpuKnown: number;
  launchMeanCpuSum: number;
  launchPeakCpuKnown: number;
  launchPeakCpuSum: number;
  launchVitalsKnown: number;
  launchMemFreeKnown: number;
  launchMemFreeSum: number;
  launchSwapKnown: number;
  launchSwapSum: number;
  launchPressured: number;
  poolVitalsKnown: number;
  poolMemFreeKnown: number;
  poolMemFreeSum: number;
  poolSwapKnown: number;
  poolSwapSum: number;
  poolPressured: number;
  usageKnown: number;
  tokensKnown: number;
  tokensSum: number;
  tokenMixKnown: number;
  tokenFreshSum: number;
  tokenReadSum: number;
  tokenWriteSum: number;
  tokenOutSum: number;
  acusKnown: number;
  acusSum: number;
  poolPctKnown: number;
  poolPctSum: number;
  modeledCostKnown: number;
  modeledCostSum: number;
  usageMissingKnown: number;
  usageSourcesKnown: number;
  usageSourceLabels: Map<string, number>;
  diffFilesKnown: number;
  diffFilesSum: number;
  diffLinesKnown: number;
  diffLinesSum: number;
  passkKnown: number;
  passkSum: number;
  reposKnown: number;
  repoLabels: Map<string, number>;
  nodeOutcomes: number;
  nodeVerdicts: Map<string, number>;
  sessionPoolOutcomes: number;
  sessionPoolVerdicts: Map<string, number>;
  recoveryChildren: number;
  recoveryReasons: Map<string, number>;
  spawnedRecoveries: number;
  modelsKnown: number;
  modelLabels: Map<string, number>;
  tiersKnown: number;
  tierLabels: Map<string, number>;
  sublanesKnown: number;
  sublaneLabels: Map<string, number>;
  batchMembers: number;
  batchSizeKnown: number;
  batchSizeSum: number;
  areasKnown: number;
  areaLabels: Map<string, number>;
  experimentArmsKnown: number;
  experimentArmCells: Map<string, ExperimentArmCell>;
  taskHashes: Map<string, number>;
  promptHashes: Map<string, number>;
  rebaseHashes: Map<string, number>;
  baseShaKnown: number;
  claimedKnown: number;
  laneOverridesKnown: number;
  laneOverrideReasons: Map<string, number>;
  laneHintsKnown: number;
  laneHintLabels: Map<string, number>;
  laneBlockedKnown: number;
  laneBlockedReasons: Map<string, number>;
  shadowKnown: number;
  shadowSupported: number;
  shadowDisagreed: number;
  shadowLanes: Map<string, number>;
  shadowStatuses: Map<string, number>;
}

const cohortKey = (workClass: string | null, lane: string): string =>
  JSON.stringify([workClass, lane]);

const dedupeKey = (workClass: string | null, lane: string, weight: number, evidenceN: number): string =>
  JSON.stringify([workClass, lane, weight, evidenceN]);

function accumulate(acc: Map<string, CohortAcc>, workClass: string | null, lane: string, o: RouterOutcome, shadow: RouteShadowEval | null): void {
  const key = cohortKey(workClass, lane);
  const c = acc.get(key) ?? {
    work_class: workClass, lane, attempts: 0, resolved: 0, merged: 0, reverted: 0,
    hinted: 0, overridden: 0, diverged: 0,
    marketDecisionsKnown: 0, marketLaneKnown: 0, marketLaneAgree: 0,
    marketLaneDiverge: 0, marketLaneNone: 0,
    marketLaneLabels: new Map(), marketPreferredLabels: new Map(),
    marketOverrideReasons: new Map(), marketReasonsKnown: 0,
    marketReasonLabels: new Map(), marketRejectedKnown: 0,
    marketRejectedReasons: new Map(),
    marketViewKnown: 0, marketViewUtilKnown: 0, marketViewUtilSum: 0,
    marketViewEmptyKnown: 0, marketViewEmptySum: 0,
    marketViewYieldKnown: 0, marketViewYieldSum: 0,
    marketViewLatencyKnown: 0, marketViewLatencySum: 0,
    marketViewPostures: new Map(), marketViewCostClasses: new Map(),
    ciKnown: 0, ciTrue: 0, mergedCostSum: 0, mergedCostN: 0, wallSum: 0, wallN: 0,
    phaseTimesKnown: 0,
    queueWaitKnown: 0, queueWaitSum: 0,
    publishWaitKnown: 0, publishWaitSum: 0,
    ciWallKnown: 0, ciWallSum: 0,
    ttmKnown: 0, ttmSum: 0,
    crossReviewKnown: 0, crossApprove: 0, crossReject: 0, crossFailed: 0, crossSkipped: 0,
    reviewLoadKnown: 0, reviewLoadTriggered: 0, reviewLoadRefused: 0,
    reviewLoadFindingsKnown: 0, reviewLoadFindingsSum: 0,
    nonHeld: 0, nonHeldEmpty: 0, nonHeldNonzeroExit: 0,
    nonHeldSkipped: 0, nonHeldDeferred: 0, nonHeldNoop: 0, nonHeldProviderWalls: 0,
    nonHeldPublishInferred: 0, nonHeldDeferCovered: 0, nonHeldNoopCovered: 0,
    nonHeldFailureClasses: new Map(), nonHeldEmptyClasses: new Map(),
    nonHeldEmptyTags: new Map(), nonHeldTaskOutcomes: new Map(), nonHeldPublishClasses: new Map(),
    nonHeldHandoffTriggers: new Map(), nonHeldHandoffLanes: new Map(), nonHeldHandoffTargets: new Map(),
    nonHeldProviderWallTriggers: new Map(), nonHeldProviderWallPatterns: new Map(),
    nonHeldProviderWallLanes: new Map(), nonHeldPoolKinds: new Map(), nonHeldSkipReasons: new Map(),
    nonHeldDeferReasons: new Map(), nonHeldNoopReasons: new Map(),
    nonHeldMarketDecisions: 0, nonHeldMarketReasonsKnown: 0,
    nonHeldMarketReasonLabels: new Map(), nonHeldMarketRejected: 0,
    nonHeldMarketRejectedReasons: new Map(), nonHeldMarketLaneKnown: 0,
    nonHeldMarketLaneAgree: 0, nonHeldMarketLaneDiverge: 0,
    nonHeldMarketLaneLabels: new Map(), nonHeldMarketPreferredKnown: 0,
    nonHeldMarketPreferredLabels: new Map(), nonHeldMarketOverrides: 0,
    nonHeldMarketOverrideReasons: new Map(),
    nonHeldMergeQueueKnown: 0, nonHeldMergeQueueBlocked: 0,
    nonHeldMergeQueueBlockedReasons: new Map(), nonHeldMergeQueueCheckFailures: 0,
    nonHeldMergeQueueRequiredCheckFailures: 0, nonHeldMergeQueueChecksPassed: 0,
    nonHeldMergeQueueConflicts: 0, nonHeldMergeQueueRetries: 0, nonHeldMergeQueueRecuts: 0,
    heldHandoffs: 0, heldHandoffTriggers: new Map(), heldHandoffLanes: new Map(),
    heldHandoffTargets: new Map(),
    heldProviderWalls: 0, heldProviderWallTriggers: new Map(), heldProviderWallPatterns: new Map(),
    heldProviderWallLanes: new Map(),
    heldPoolThrottles: 0, heldPoolKinds: new Map(),
    mergeQueueKnown: 0, mergeQueueBlocked: 0, mergeQueueBlockedReasons: new Map(),
    mergeQueueCheckFailures: 0, mergeQueueRequiredCheckFailures: 0,
    mergeQueueChecksPassed: 0, mergeQueueConflicts: 0, mergeQueueRetries: 0,
    mergeQueueRecuts: 0,
    redMasterKnown: 0, redMasterUnresolved: 0, redMasterFixKnown: 0, redMasterFixSum: 0,
    launchFailuresKnown: 0, launchFailReasons: new Map(), launchFailClasses: new Map(),
    launchFailActions: new Map(), launchFailAttemptKnown: 0, launchFailAttemptSum: 0,
    dupcheckKnown: 0, dupcheckActions: new Map(), dupcheckTags: new Map(),
    launchProbeKnown: 0, launchProbeMeasured: 0,
    launchPeakProcKnown: 0, launchPeakProcSum: 0,
    launchMeanCpuKnown: 0, launchMeanCpuSum: 0,
    launchPeakCpuKnown: 0, launchPeakCpuSum: 0,
    launchVitalsKnown: 0, launchMemFreeKnown: 0, launchMemFreeSum: 0,
    launchSwapKnown: 0, launchSwapSum: 0, launchPressured: 0,
    poolVitalsKnown: 0, poolMemFreeKnown: 0, poolMemFreeSum: 0,
    poolSwapKnown: 0, poolSwapSum: 0, poolPressured: 0,
    usageKnown: 0, tokensKnown: 0, tokensSum: 0,
    tokenMixKnown: 0, tokenFreshSum: 0, tokenReadSum: 0, tokenWriteSum: 0, tokenOutSum: 0,
    acusKnown: 0, acusSum: 0, poolPctKnown: 0, poolPctSum: 0,
    modeledCostKnown: 0, modeledCostSum: 0, usageMissingKnown: 0,
    usageSourcesKnown: 0, usageSourceLabels: new Map(),
    diffFilesKnown: 0, diffFilesSum: 0, diffLinesKnown: 0, diffLinesSum: 0,
    passkKnown: 0, passkSum: 0,
    reposKnown: 0, repoLabels: new Map(),
    nodeOutcomes: 0, nodeVerdicts: new Map(),
    sessionPoolOutcomes: 0, sessionPoolVerdicts: new Map(),
    recoveryChildren: 0, recoveryReasons: new Map(), spawnedRecoveries: 0,
    modelsKnown: 0, modelLabels: new Map(),
    tiersKnown: 0, tierLabels: new Map(),
    sublanesKnown: 0, sublaneLabels: new Map(),
    batchMembers: 0, batchSizeKnown: 0, batchSizeSum: 0,
    areasKnown: 0, areaLabels: new Map(),
    experimentArmsKnown: 0, experimentArmCells: new Map(),
    taskHashes: new Map(), promptHashes: new Map(), rebaseHashes: new Map(),
    baseShaKnown: 0,
    claimedKnown: 0, laneOverridesKnown: 0, laneOverrideReasons: new Map(),
    laneHintsKnown: 0, laneHintLabels: new Map(),
    laneBlockedKnown: 0, laneBlockedReasons: new Map(),
    shadowKnown: 0, shadowSupported: 0, shadowDisagreed: 0,
    shadowLanes: new Map(), shadowStatuses: new Map(),
  };
  c.attempts++;
  // Decision-fidelity coverage counts ride the same member set: the
  // standing route_decision's recorded hint/override verdicts and whether
  // the lane that ran diverged from the market's recorded pick. All three
  // stay honest zero when no member carried the evidence — the outcome
  // fold already ran, so an absent signal is a recorded absence.
  if (o.market_preferred !== null) c.hinted++;
  if (o.market_override !== null) c.overridden++;
  if (o.lane !== null && o.market_lane !== null && o.lane !== o.market_lane) c.diverged++;
  // The market's route_decision verdict detail — the same newest
  // decision's chosen/preferred lanes, override and reason codes and
  // per-lane rejections router.weight-proposals tallies per group,
  // folded here over every member outcome. The decision gate matches
  // the sibling: any recorded market_* field means the job's newest
  // decision row named it, and a decision whose every field failed to
  // parse stays uncounted. The lane split keeps the recorded-running-
  // lane gate `diverged` applies — a member attributed through the
  // chosen-lane fallback recorded no running lane, so it holds
  // lane_known coverage without an agree/diverge verdict. Rejected
  // lanes fold under the same gate (a non-empty list satisfies it) and
  // each member contributes each distinct code once however many lanes
  // rejected it for it. Advisory only — none of it feeds the weight.
  if (o.market_lane !== null || o.market_preferred !== null || o.market_override !== null ||
      o.market_reasons !== null || o.market_rejected !== null) {
    c.marketDecisionsKnown++;
    if (o.market_lane === null) c.marketLaneNone++;
    else {
      c.marketLaneKnown++;
      if (o.lane !== null) {
        if (o.market_lane === o.lane) c.marketLaneAgree++;
        else c.marketLaneDiverge++;
      }
      incrementTally(c.marketLaneLabels, o.market_lane);
    }
    if (o.market_preferred !== null) incrementTally(c.marketPreferredLabels, o.market_preferred);
    if (o.market_override !== null) incrementTally(c.marketOverrideReasons, o.market_override);
    if (o.market_reasons !== null && o.market_reasons.length > 0) {
      c.marketReasonsKnown++;
      for (const code of o.market_reasons) incrementTally(c.marketReasonLabels, code);
    }
    if (o.market_rejected !== null && o.market_rejected.length > 0) {
      c.marketRejectedKnown++;
      const rejectedCodes = new Set<string>();
      for (const entry of o.market_rejected) {
        if (entry.reasons === null) continue;
        for (const code of entry.reasons) rejectedCodes.add(code);
      }
      for (const code of rejectedCodes) incrementTally(c.marketRejectedReasons, code);
    }
  }
  // The market's recorded lane view is decision-time market evidence
  // about the executor behind each outcome's merge verdict — the same
  // newest route_decision's ranking_inputs entry for the lane that ran,
  // the lane_view() snapshot choose() sorted on. Each signal keeps its
  // own coverage like every sibling mean: a view whose entry parsed
  // without a figure counts toward marketViewKnown but no signal cell,
  // and the posture/cost_class labels tally only when recorded. The
  // join requires the outcome's standing lane, so every view here
  // describes the cohort's own lane. Advisory only — none of it feeds
  // the weight; the same per-group fold router.weight-proposals
  // applies.
  if (o.market_view !== null) {
    c.marketViewKnown++;
    const view = o.market_view;
    if (view.utilization !== null) { c.marketViewUtilKnown++; c.marketViewUtilSum += view.utilization; }
    if (view.empty_rate !== null) { c.marketViewEmptyKnown++; c.marketViewEmptySum += view.empty_rate; }
    if (view.yield_rate !== null) { c.marketViewYieldKnown++; c.marketViewYieldSum += view.yield_rate; }
    if (view.latency_s !== null) { c.marketViewLatencyKnown++; c.marketViewLatencySum += view.latency_s; }
    if (view.posture !== null) incrementTally(c.marketViewPostures, view.posture);
    if (view.cost_class !== null) incrementTally(c.marketViewCostClasses, view.cost_class);
  }
  if (o.merged !== null) {
    c.resolved++;
    if (o.merged) {
      // A recorded revert resolves the merge verdict but never holds it —
      // the same rule the router.weight-proposals and lane-outcome folds
      // apply, so merge_rate, the pool rate and cost_per_merged_usd all
      // rest on held merges only.
      if (o.reverted === true) c.reverted++;
      else {
        c.merged++;
        if (o.cost_usd !== null) { c.mergedCostSum += o.cost_usd; c.mergedCostN++; }
      }
    }
  }
  if (o.ci_first_pass !== null) { c.ciKnown++; if (o.ci_first_pass) c.ciTrue++; }
  if (o.wall_s !== null) { c.wallSum += o.wall_s; c.wallN++; }
  // Lifecycle phase durations: the boundary-pair waits and check walls
  // the outcome fold already derived — queue_wait_s the arrival →
  // first-dispatch admission wait, publish_wait_s the finish → publish
  // station wait, ci_wall_s the exactly-one ci_start/ci_complete pair
  // and ttm_s the standing merge verdict's recorded opened-to-merged
  // seconds (the fold keeps it only on a merge verdict, so non-merge
  // members contribute the other three but never a stale ttm figure).
  // Each signal keeps its own coverage like every sibling mean — a
  // member whose boundary evidence aged out or stayed ambiguous
  // contributes no cell for that phase, never a guessed duration —
  // and phaseTimesKnown counts members carrying at least one recorded
  // figure. The same per-group means router.weight-proposals carries,
  // folded here over every member outcome (resolved or not, the
  // cohort's attempts): where mean_wall_s reports the run's own wall,
  // this block reports the waits and check walls around it, so a
  // cohort whose merges sat hours in queue, waited on a behind
  // publish station or burned long CI walls reads the recorded phase
  // mix beside its merge rate. Advisory only — none of it feeds the
  // weight. phaseTimesKnown counts members, not signals: a member
  // carrying several phase figures still contributes once.
  const hasPhaseTime = o.queue_wait_s !== null || o.publish_wait_s !== null
    || o.ci_wall_s !== null || o.ttm_s !== null;
  if (hasPhaseTime) c.phaseTimesKnown++;
  if (o.queue_wait_s !== null) { c.queueWaitKnown++; c.queueWaitSum += o.queue_wait_s; }
  if (o.publish_wait_s !== null) { c.publishWaitKnown++; c.publishWaitSum += o.publish_wait_s; }
  if (o.ci_wall_s !== null) { c.ciWallKnown++; c.ciWallSum += o.ci_wall_s; }
  if (o.ttm_s !== null) { c.ttmKnown++; c.ttmSum += o.ttm_s; }
  // The cross-review join is the standing PR's newest recorded
  // cross-model verdict — approve/reject are the reviewer's answers,
  // failed/skipped the recorded non-verdicts. Advisory context: it
  // tallies the verdict mix, never the weight — the same fold
  // router.weight-proposals applies.
  if (o.cross_review !== null) {
    c.crossReviewKnown++;
    if (o.cross_review.outcome === 'approve') c.crossApprove++;
    else if (o.cross_review.outcome === 'reject') c.crossReject++;
    else if (o.cross_review.outcome === 'failed') c.crossFailed++;
    else c.crossSkipped++;
  }
  // The review-signal join is producer-side load evidence like
  // cross_review: the standing PR's newest recorded Devin review-gate
  // observation — how much automated review the head attracted —
  // tallied as advisory context, never the weight. A 'refused'
  // observation carries no findings by contract and counts toward the
  // state tally only; a null findings count (fetch failed) is unknown,
  // never a zero.
  if (o.review_load !== null) {
    c.reviewLoadKnown++;
    if (o.review_load.state === 'triggered') c.reviewLoadTriggered++;
    else c.reviewLoadRefused++;
    if (o.review_load.findings !== null) {
      c.reviewLoadFindingsKnown++;
      c.reviewLoadFindingsSum += o.review_load.findings;
    }
  }
  // Non-held verdict evidence: every member outcome that produced no held
  // merge — closed, reverted or still unresolved — tallies the recorded
  // verdicts the outcome fold already joined, the same advisory context
  // router.weight-proposals' unknown cohort carries. The finish verdicts
  // (empty diff, nonzero exit, failure/empty classes) plus the fleet's
  // recorded post-hoc empty-tag triage, the batch member's
  // task_outcome word and the publish-station class say what the work
  // recorded; the launch-decision verdicts (skipped/deferred/noop) say the
  // fleet chose not to run or hold it — and each carries its recorded
  // reason beside the count: the standing decline's skip_reason (or
  // `code:<skip_code>` for a gate-code-only decline, 'unlabeled' when the
  // verdict row recorded no bounded reason), the keep-queued defer_reason
  // and the terminal no-op noop_reason, the same keys the sibling's
  // unknown_skip_reasons/unknown_defer_reasons/unknown_noop_reasons
  // tallies apply so the tallies reconcile with the verdict counts; the
  // handoff advisory, confirmed autobackoff hold and slot-throttle
  // receipt say the provider environment intervened. A reverted merge
  // reaches publish but never holds, so it
  // lands here with whatever stage verdicts its run recorded. Advisory
  // only — none of it feeds the weight.
  if (!(o.merged === true && o.reverted !== true)) {
    c.nonHeld++;
    if (o.empty === true) c.nonHeldEmpty++;
    if (o.exit_code !== null && o.exit_code !== 0) c.nonHeldNonzeroExit++;
    if (o.skipped === true) {
      c.nonHeldSkipped++;
      incrementTally(c.nonHeldSkipReasons,
        o.skip_reason ?? (o.skip_code !== null ? `code:${o.skip_code}` : 'unlabeled'));
    }
    if (o.deferred === true) {
      c.nonHeldDeferred++;
      incrementTally(c.nonHeldDeferReasons, o.defer_reason ?? 'unlabeled');
    }
    if (o.noop === true) {
      c.nonHeldNoop++;
      incrementTally(c.nonHeldNoopReasons, o.noop_reason ?? 'unlabeled');
    }
    // The dedupe machinery's recorded cover cites — a keep-queued defer or
    // terminal no-op verdict naming another job as the covering attempt
    // reads differently than one citing nothing; a self-cite (the job's own
    // in-flight attempt) is excluded, the same non-self rule the sibling's
    // unknown_defer_covered/unknown_noop_covered counts keep.
    if (o.defer_repeat_of !== null && o.defer_repeat_of !== o.job_id) c.nonHeldDeferCovered++;
    if (o.noop_repeat_of !== null && o.noop_repeat_of !== o.job_id) c.nonHeldNoopCovered++;
    if (o.provider_wall_pattern !== null) c.nonHeldProviderWalls++;
    if (o.failure_class !== null) incrementTally(c.nonHeldFailureClasses, o.failure_class);
    if (o.empty_class !== null) incrementTally(c.nonHeldEmptyClasses, o.empty_class);
    // The fleet's recorded post-hoc empty-job triage — the same
    // job.empty-tag.v1 vocabulary router.weight-proposals' unknown cohort
    // tallies as unknown_empty_tags. The tag joins by job id from
    // metrics/empty-tags.jsonl, so it stands beside the finish row's own
    // empty_class classification: an empty finish reads with its recorded
    // cause (already_done, pool_cap, blocked, no_change_needed or the
    // fleet's own unknown) instead of only the bare empty flag. Each
    // member contributes once per recorded tag, largest first.
    if (o.empty_tag !== null) incrementTally(c.nonHeldEmptyTags, o.empty_tag);
    if (o.task_outcome !== null) incrementTally(c.nonHeldTaskOutcomes, o.task_outcome);
    if (o.publish_class !== null) incrementTally(c.nonHeldPublishClasses, o.publish_class);
    // The standing publish verdict's inferred flag splits the block's
    // publish evidence into the reaper's heuristic guess and measured
    // verdicts — the same unknown_publish_inferred count the sibling keeps.
    if (o.publish_inferred === true) c.nonHeldPublishInferred++;
    if (o.handoff_trigger !== null) incrementTally(c.nonHeldHandoffTriggers, o.handoff_trigger);
    // The advisory's recorded lane and target complete the handoff triple
    // beside the trigger — the same unknown_handoff_lanes/targets tallies.
    if (o.handoff_lane !== null) incrementTally(c.nonHeldHandoffLanes, o.handoff_lane);
    if (o.handoff_target !== null) incrementTally(c.nonHeldHandoffTargets, o.handoff_target);
    if (o.provider_wall_pattern !== null && o.provider_wall_trigger !== null) {
      incrementTally(c.nonHeldProviderWallTriggers, o.provider_wall_trigger);
    }
    // The pattern signature and held lane complete the wall triple the
    // outcome fold joins — finer than the derived trigger family, the
    // same detail the sibling's unknown_provider_wall_patterns/lanes
    // tallies carry: an out-of-table pattern still tallies with no
    // trigger cell, and a malformed lane dropped to null at the fold
    // tallies nothing.
    if (o.provider_wall_pattern !== null) incrementTally(c.nonHeldProviderWallPatterns, o.provider_wall_pattern);
    if (o.provider_wall_lane !== null) incrementTally(c.nonHeldProviderWallLanes, o.provider_wall_lane);
    if (o.pool_kind !== null) incrementTally(c.nonHeldPoolKinds, o.pool_kind);
    // The market's recorded routing verdict on the same non-held
    // members — the newest route_decision's chosen/preferred lanes,
    // override, reason_codes and per-lane rejections the outcome fold
    // already joined, the same fields the market_decisions block
    // tallies over every member scoped here to the members that
    // produced no held merge: the sibling router.weight-proposals
    // unknown_market_* cluster per cohort. Queue-side routing-intent
    // context — it names where the market sent the unexplained work
    // and why, and never feeds the weight. The decision gate matches
    // market_decisions (any recorded market_* field means the job's
    // newest decision row named it); the chosen-lane agree/diverge
    // split keeps the same recorded-lane gate — a member attributed
    // through the chosen-lane fallback recorded no running lane, so
    // it holds lanes_known coverage without an agree/diverge verdict.
    // Rejected lanes fold under the same gate (a non-empty list
    // satisfies it) and each member contributes each distinct code
    // once however many lanes rejected it for it.
    if (o.market_lane !== null || o.market_preferred !== null || o.market_override !== null ||
        o.market_reasons !== null || o.market_rejected !== null) {
      c.nonHeldMarketDecisions++;
      if (o.market_reasons !== null && o.market_reasons.length > 0) {
        c.nonHeldMarketReasonsKnown++;
        for (const code of o.market_reasons) incrementTally(c.nonHeldMarketReasonLabels, code);
      }
      if (o.market_rejected !== null && o.market_rejected.length > 0) {
        c.nonHeldMarketRejected++;
        const rejectedCodes = new Set<string>();
        for (const entry of o.market_rejected) {
          if (entry.reasons === null) continue;
          for (const code of entry.reasons) rejectedCodes.add(code);
        }
        for (const code of rejectedCodes) incrementTally(c.nonHeldMarketRejectedReasons, code);
      }
      if (o.market_lane !== null) {
        c.nonHeldMarketLaneKnown++;
        if (o.lane !== null) {
          if (o.market_lane === o.lane) c.nonHeldMarketLaneAgree++;
          else c.nonHeldMarketLaneDiverge++;
        }
        incrementTally(c.nonHeldMarketLaneLabels, o.market_lane);
      }
      if (o.market_preferred !== null) {
        c.nonHeldMarketPreferredKnown++;
        incrementTally(c.nonHeldMarketPreferredLabels, o.market_preferred);
      }
      if (o.market_override !== null) {
        c.nonHeldMarketOverrides++;
        incrementTally(c.nonHeldMarketOverrideReasons, o.market_override);
      }
    }
    // The merge-events queue evidence on the same non-held members —
    // the standing PR's recorded blocked reasons, check failures,
    // checks-passed boundary verdict, conflicts, retries and recuts the
    // outcome fold already joined as `merge_queue`, scoped here to the
    // members that produced no held merge: the sibling
    // router.weight-proposals unknown_merge_queue_* cluster per cohort.
    // Queue-side post-publish context — it names what the merge queue
    // was doing with the cohort's unexplained work while its merge
    // verdict stayed unheld, and never feeds the weight. Each member
    // contributes once per recorded signal under the same gates the
    // cohort-level merge_queue block applies.
    if (o.merge_queue !== null) {
      c.nonHeldMergeQueueKnown++;
      if (o.merge_queue.blocked_reasons.length > 0) {
        c.nonHeldMergeQueueBlocked++;
        for (const reason of o.merge_queue.blocked_reasons) {
          incrementTally(c.nonHeldMergeQueueBlockedReasons, reason);
        }
      }
      if (o.merge_queue.check_failures > 0) c.nonHeldMergeQueueCheckFailures++;
      if (o.merge_queue.required_check_failures > 0) c.nonHeldMergeQueueRequiredCheckFailures++;
      if (o.merge_queue.checks_passed > 0) c.nonHeldMergeQueueChecksPassed++;
      if (o.merge_queue.conflicts > 0) c.nonHeldMergeQueueConflicts++;
      if (o.merge_queue.retries > 0) c.nonHeldMergeQueueRetries++;
      if (o.merge_queue.recuts > 0) c.nonHeldMergeQueueRecuts++;
    }
  }
  // Provider-environment evidence on held merges: the same three
  // families the non_held block tallies — the session-handoff
  // advisory, the confirmed autobackoff provider-wall hold and the
  // slot-throttle pool detection — are attempt evidence the outcome
  // fold keeps newest-recognized-wins, so a later merge verdict never
  // clears them and a held merge can carry a recorded wall, handoff
  // or throttle detection the non_held gate structurally excludes.
  // This is the held-side complement the sibling
  // router.weight-proposals' known cohort already reports: each
  // family keeps the same member gate (a handoff advisory's recorded
  // trigger, a hold receipt's bounded pattern id — an out-of-table
  // pattern still counts with no trigger cell — and a pool receipt's
  // closed-vocabulary kind) and the same label detail, folded here
  // over the merges the cohort's weight actually rests on so a merge
  // rate built on provider-walled, handed-off or throttled work
  // reads the recorded mix beside it. Every member is counted once
  // per family across the two blocks — held merges here, everything
  // else in non_held — with no overlap. Advisory only — none of it
  // feeds the weight.
  if (o.merged === true && o.reverted !== true) {
    if (o.handoff_trigger !== null) {
      c.heldHandoffs++;
      incrementTally(c.heldHandoffTriggers, o.handoff_trigger);
    }
    if (o.handoff_lane !== null) incrementTally(c.heldHandoffLanes, o.handoff_lane);
    if (o.handoff_target !== null) incrementTally(c.heldHandoffTargets, o.handoff_target);
    if (o.provider_wall_pattern !== null) {
      c.heldProviderWalls++;
      incrementTally(c.heldProviderWallPatterns, o.provider_wall_pattern);
      if (o.provider_wall_trigger !== null) incrementTally(c.heldProviderWallTriggers, o.provider_wall_trigger);
    }
    if (o.provider_wall_lane !== null) incrementTally(c.heldProviderWallLanes, o.provider_wall_lane);
    if (o.pool_kind !== null) {
      c.heldPoolThrottles++;
      incrementTally(c.heldPoolKinds, o.pool_kind);
    }
  }
  // Merge-queue evidence: the standing PR's recorded merge-events
  // observations, joined by the outcome fold. Each member contributes
  // once per recorded signal — a PR blocked on two reasons counts in
  // both reason cells — so the tallies describe how much queue friction
  // the cohort's outcomes rested on, the same fold
  // router.weight-proposals applies. Advisory only — none of it feeds
  // the weight.
  if (o.merge_queue !== null) {
    c.mergeQueueKnown++;
    if (o.merge_queue.blocked_reasons.length > 0) {
      c.mergeQueueBlocked++;
      for (const reason of o.merge_queue.blocked_reasons) {
        incrementTally(c.mergeQueueBlockedReasons, reason);
      }
    }
    if (o.merge_queue.check_failures > 0) c.mergeQueueCheckFailures++;
    if (o.merge_queue.required_check_failures > 0) c.mergeQueueRequiredCheckFailures++;
    if (o.merge_queue.checks_passed > 0) c.mergeQueueChecksPassed++;
    if (o.merge_queue.conflicts > 0) c.mergeQueueConflicts++;
    if (o.merge_queue.retries > 0) c.mergeQueueRetries++;
    if (o.merge_queue.recuts > 0) c.mergeQueueRecuts++;
  }
  // Red-master evidence: the standing PR's recorded merge-pipeline
  // breakage, joined by the outcome fold. A recorded culprit is proof
  // the merge landed and observably broke the default branch, so the
  // tally covers every member carrying it — held merges included, the
  // same fold router.weight-proposals applies. `minutes_to_fix` null
  // marks the incident still unfixed at report time; the resolved
  // subset's recorded spans average into minutes_to_fix_mean. Advisory
  // only — none of it feeds the weight.
  if (o.red_master !== null) {
    c.redMasterKnown++;
    if (o.red_master.minutes_to_fix === null) c.redMasterUnresolved++;
    else { c.redMasterFixKnown++; c.redMasterFixSum += o.red_master.minutes_to_fix; }
  }
  // Launch-failure evidence: the fleet's recorded classified launch-death
  // receipt — dispatchd's launch_failed rows joined by the outcome fold.
  // The newest recognized row stands and a later successful launch does
  // not supersede it, so a resolved member still carries the recorded
  // death of an earlier attempt — launch churn the cohort's held-merge
  // tally otherwise hides. Each member contributes once per recorded
  // word; class, action and attempt join only inside their closed
  // vocabularies, matching the sibling tallies
  // router.weight-proposals applies. Advisory only — none of it feeds
  // the weight.
  if (o.launch_fail_reason !== null) {
    c.launchFailuresKnown++;
    incrementTally(c.launchFailReasons, o.launch_fail_reason);
    if (o.launch_fail_class !== null) incrementTally(c.launchFailClasses, o.launch_fail_class);
    if (o.launch_fail_action !== null) incrementTally(c.launchFailActions, o.launch_fail_action);
    if (o.launch_fail_attempt !== null) { c.launchFailAttemptKnown++; c.launchFailAttemptSum += o.launch_fail_attempt; }
  }
  // Dupcheck-gate evidence: the pre-launch duplicate screen's standing
  // decision and post-hoc outcome tag the outcome fold joined from
  // metrics/dupcheck.jsonl — the same per-group figures
  // router.weight-proposals tallies as dupcheck_known/actions/tags,
  // folded here per (work_class, lane) cohort over every member
  // outcome. The gate verdict is launch-side evidence about the
  // attempt — a warn decision or an already_done confirmation reads
  // beside held merges and non-held verdicts alike — and each member
  // contributes once per recorded word under the sibling's gate: a
  // decision row always carries its action, the tag folds
  // independently, and dupcheck_confidence stays untallied like the
  // sibling's. Advisory only — none of it feeds the weight.
  if (o.dupcheck_action !== null || o.dupcheck_tag !== null) {
    c.dupcheckKnown++;
    if (o.dupcheck_action !== null) incrementTally(c.dupcheckActions, o.dupcheck_action);
    if (o.dupcheck_tag !== null) incrementTally(c.dupcheckTags, o.dupcheck_tag);
  }
  // Host-resource evidence: the same recorded environment figures
  // router.weight-proposals reports per group, folded here per
  // (work_class, lane) cohort. `launch_probe` tallies the fleet's
  // first-minute launch-cost probe the outcome fold joined — gated on
  // the standing probe verdict like the sibling fold, with each figure
  // keeping its own coverage inside. `launch_vitals` and `pool_vitals`
  // keep the dispatch receipts' and slot-throttle detector's host
  // mem_free_pct/swap_gb readings as per-signal coverage and means;
  // each `pressured` count applies the fleet's own MEMORY_GUARD severe
  // legs — free below lowFreePct or swap over swapBackstopGb, the same
  // lines the launch-pressure backlog's pressured cohort uses — once
  // per member however many legs breach. Advisory context like every
  // sibling block — none of it feeds the weight.
  if (o.launch_cost_status !== null) {
    c.launchProbeKnown++;
    if (o.launch_cost_status === 'measured') c.launchProbeMeasured++;
    if (o.launch_peak_processes !== null) { c.launchPeakProcKnown++; c.launchPeakProcSum += o.launch_peak_processes; }
    if (o.launch_mean_cpu_pct !== null) { c.launchMeanCpuKnown++; c.launchMeanCpuSum += o.launch_mean_cpu_pct; }
    if (o.launch_peak_cpu_pct !== null) { c.launchPeakCpuKnown++; c.launchPeakCpuSum += o.launch_peak_cpu_pct; }
  }
  if (o.launch_mem_free_pct !== null || o.launch_swap_gb !== null) c.launchVitalsKnown++;
  if (o.launch_mem_free_pct !== null) { c.launchMemFreeKnown++; c.launchMemFreeSum += o.launch_mem_free_pct; }
  if (o.launch_swap_gb !== null) { c.launchSwapKnown++; c.launchSwapSum += o.launch_swap_gb; }
  if ((o.launch_mem_free_pct !== null && o.launch_mem_free_pct < MEMORY_GUARD.lowFreePct)
      || (o.launch_swap_gb !== null && o.launch_swap_gb > MEMORY_GUARD.swapBackstopGb)) c.launchPressured++;
  if (o.pool_mem_free_pct !== null || o.pool_swap_gb !== null) c.poolVitalsKnown++;
  if (o.pool_mem_free_pct !== null) { c.poolMemFreeKnown++; c.poolMemFreeSum += o.pool_mem_free_pct; }
  if (o.pool_swap_gb !== null) { c.poolSwapKnown++; c.poolSwapSum += o.pool_swap_gb; }
  if ((o.pool_mem_free_pct !== null && o.pool_mem_free_pct < MEMORY_GUARD.lowFreePct)
      || (o.pool_swap_gb !== null && o.pool_swap_gb > MEMORY_GUARD.swapBackstopGb)) c.poolPressured++;
  // Recorded resource-consumption evidence: the finish row's usage
  // block and diff metrics plus the cost-projection joins the outcome
  // fold already carries — tokens_total and its in/out/cache breakdown,
  // acus (the Devin lane's billed ACU spend), pool_pct_used (the
  // reward-signals ledger's subscription-pool percentage points),
  // modeled_cost_usd (the job-cost-model ledger's summed modeled
  // estimate), the usage_missing capture-gap label, the usage_source
  // measurement-path label and the finish row's diff_files/diff_lines.
  // Each figure keeps its own unit and coverage — the means never mix
  // across units — and the token mix tallies only under the sibling
  // fold's validity rule (all four breakdown figures recorded,
  // non-negative, a positive tokens_total and cache_read + cache_write
  // <= tokens_in so fresh input cannot go negative). usageKnown counts
  // members carrying at least one recorded signal, the same umbrella
  // coverage phase_times_known keeps. This is the per-cohort "what the
  // work consumed and produced" evidence cost_per_merged_usd cannot
  // show — that figure covers only cost_usd-recording lanes, while
  // subscription lanes' consumption evidence is exactly these fields.
  // Advisory only — none of it feeds the weight; the same per-group
  // fold router.weight-proposals applies.
  if (o.tokens_total !== null || o.acus !== null || o.pool_pct_used !== null
      || o.modeled_cost_usd !== null || o.usage_missing !== null || o.usage_source !== null
      || o.diff_files !== null || o.diff_lines !== null) c.usageKnown++;
  if (o.tokens_total !== null) { c.tokensKnown++; c.tokensSum += o.tokens_total; }
  if (o.tokens_in !== null && o.tokens_out !== null && o.tokens_cache_read !== null && o.tokens_cache_write !== null
      && o.tokens_in >= 0 && o.tokens_out >= 0 && o.tokens_cache_read >= 0 && o.tokens_cache_write >= 0
      && o.tokens_total !== null && o.tokens_total > 0 && o.tokens_cache_read + o.tokens_cache_write <= o.tokens_in) {
    c.tokenMixKnown++;
    c.tokenFreshSum += (o.tokens_in - o.tokens_cache_read - o.tokens_cache_write) / o.tokens_total;
    c.tokenReadSum += o.tokens_cache_read / o.tokens_total;
    c.tokenWriteSum += o.tokens_cache_write / o.tokens_total;
    c.tokenOutSum += o.tokens_out / o.tokens_total;
  }
  if (o.acus !== null) { c.acusKnown++; c.acusSum += o.acus; }
  if (o.pool_pct_used !== null) { c.poolPctKnown++; c.poolPctSum += o.pool_pct_used; }
  if (o.modeled_cost_usd !== null) { c.modeledCostKnown++; c.modeledCostSum += o.modeled_cost_usd; }
  if (o.usage_missing !== null) c.usageMissingKnown++;
  // The usage_source measurement-path label tallies per cohort like the
  // sibling's usage_sources top-labels — which recorded path supplied
  // the cohort's usage figures (devin-sessions-db, claude-result-json,
  // tokens-line), so a cohort whose consumption evidence arrived mostly
  // through the fallback path reads differently than one measured
  // first-hand. The bounded identifier label the outcome fold already
  // joined needs no length guard here.
  if (o.usage_source !== null) { c.usageSourcesKnown++; incrementTally(c.usageSourceLabels, o.usage_source); }
  if (o.diff_files !== null) { c.diffFilesKnown++; c.diffFilesSum += o.diff_files; }
  if (o.diff_lines !== null) { c.diffLinesKnown++; c.diffLinesSum += o.diff_lines; }
  // Eval-score evidence: the (lane, model) pair's standing pass^k the
  // outcome fold joined from the latest eval.lane-scores.v1 projection
  // — the same per-group figures router.weight-proposals tallies as
  // passk_known/passk_mean, folded here per (work_class, lane) cohort
  // over every member outcome. The score is a snapshot of the pair's
  // current eval standing applied to the whole retained window, not a
  // per-attempt measurement, and the fold only sets it when lane and
  // model both resolved under a healthy projection — so the coverage
  // count reads exactly the members the eval evidence reached, with
  // inputs.evidence.eval reporting the projection's own health.
  // Advisory only — none of it feeds the weight.
  if (o.passk !== null) { c.passkKnown++; c.passkSum += o.passk; }
  // Composition evidence: the recorded identity and executor mix behind
  // the cohort's outcomes — the same per-group tallies
  // router.weight-proposals carries, folded here over every member
  // outcome (resolved or not, the cohort's attempts). `repo`, `model`,
  // `tier`, `sublane`, `ab`/`arm`, `batch`, `batch_size` and `area` are
  // launch, claim and session receipts the outcome fold already joined
  // in bounded shapes; model/tier alone arrive as free strings, so
  // overlong recorded values are skipped here under the sibling's
  // 128-char bound, never truncated into a misleading cell. The
  // (ab, arm) pair keys its cell with the missing half null — the
  // same honest key foldExperimentArms uses. Advisory only — none of
  // it feeds the weight.
  if (o.repo !== null) { c.reposKnown++; incrementTally(c.repoLabels, o.repo); }
  if (o.model !== null && o.model.length <= MAX_EXECUTOR_LABEL_CHARS) {
    c.modelsKnown++; incrementTally(c.modelLabels, o.model);
  }
  if (o.tier !== null && o.tier.length <= MAX_EXECUTOR_LABEL_CHARS) {
    c.tiersKnown++; incrementTally(c.tierLabels, o.tier);
  }
  if (o.sublane !== null) { c.sublanesKnown++; incrementTally(c.sublaneLabels, o.sublane); }
  if (o.batch !== null) c.batchMembers++;
  if (o.batch_size !== null) { c.batchSizeKnown++; c.batchSizeSum += o.batch_size; }
  if (o.area !== null) { c.areasKnown++; incrementTally(c.areaLabels, o.area); }
  if (o.ab !== null || o.arm !== null) {
    c.experimentArmsKnown++;
    const cellKey = JSON.stringify([o.ab, o.arm]);
    const cell = c.experimentArmCells.get(cellKey) ?? { ab: o.ab, arm: o.arm, jobs: 0 };
    cell.jobs++;
    c.experimentArmCells.set(cellKey, cell);
  }
  // Execution-provenance evidence: which machinery actually ran the
  // attempt, joined onto realized outcomes — the same per-group
  // figures router.weight-proposals carries, folded here per
  // (work_class, lane) cohort over every member outcome. The node
  // runner's `phm-node-runner.v1` finish verdict and the session
  // pool's `fleet.session-pool.v1` finish verdict are attempt
  // evidence for offloaded work that produces artifacts or queue
  // result references rather than pull requests — a recorded verdict
  // means the job reached its merge verdict through another path
  // after that attempt, so the tallies show how much of the cohort's
  // held-merge evidence survived node-pool or session-pool execution.
  // The claude-recovery join is respawn provenance: the spawned
  // child's recovery_parent/reason tallies the respawn mix (a child
  // whose link recorded no usable cause counts toward
  // recovery_children_known but no reason cell, the same gate the
  // sibling applies) and the parent's spawned_recovery marker counts
  // jobs that provably earned a respawn. Advisory only — none of it
  // feeds the weight.
  if (o.node_outcome !== null) {
    c.nodeOutcomes++;
    incrementTally(c.nodeVerdicts, o.node_outcome);
  }
  if (o.session_pool_outcome !== null) {
    c.sessionPoolOutcomes++;
    incrementTally(c.sessionPoolVerdicts, o.session_pool_outcome);
  }
  if (o.recovery_parent !== null) {
    c.recoveryChildren++;
    if (o.recovery_reason !== null) incrementTally(c.recoveryReasons, o.recovery_reason);
  }
  if (o.spawned_recovery === true) c.spawnedRecoveries++;
  // Attempt-identity evidence: the recorded launch_precheck digests the
  // outcome fold joined — task_hash the normalized task text's sha256
  // (stable across recuts, lanes and retry bases, the empty gate's
  // task_empty_repeat_24h key), prompt_hash the whole prompt file's,
  // base_sha the upstream base object id and rebase_hash the
  // rebase-request digest (RQ-DRAIN-PHX-REB-* only). The digests tally
  // per digest so a cohort's merge rate computed over the same recorded
  // identity twice — a re-cut or retried task the dedupe machinery
  // failed to keep to one attempt — reads as the repeat share it is,
  // the same repeat signal foldAttemptIdentityOutcomes tallies
  // fleet-wide scoped to the cohort; base_sha is a qualifier of the
  // identity, never an identity of its own, so it tallies coverage
  // only. Batch members' batch_claim/task_outcome rows carry no
  // identity spread, so a job claimed only through its batch session
  // reads null — a recorded floor, never a guessed identity. Advisory
  // only — none of it feeds the weight; the same per-group fold
  // router.weight-proposals applies.
  if (o.task_hash !== null) c.taskHashes.set(o.task_hash, (c.taskHashes.get(o.task_hash) ?? 0) + 1);
  if (o.prompt_hash !== null) c.promptHashes.set(o.prompt_hash, (c.promptHashes.get(o.prompt_hash) ?? 0) + 1);
  if (o.rebase_hash !== null) c.rebaseHashes.set(o.rebase_hash, (c.rebaseHashes.get(o.rebase_hash) ?? 0) + 1);
  if (o.base_sha !== null) c.baseShaKnown++;
  // Claim-side lane-move evidence: the dispatch claim's own routing
  // record the outcome fold joined — `claimed` the claim/batch_claim
  // receipt itself (sticky-true, on-hint claims included), the
  // newest claim's `lane_override`/`lane_hint` pair when the launch
  // left its hinted lane, and the refused preferred lane's recorded
  // `lane_hint_blocked_by` codes. This is the launch-side sibling of
  // the market_decisions block above: the decision row says what the
  // market chose, the claim row says what dispatch actually did, and
  // a later hysteresis release, batch move or lane change can
  // legitimately diverge — so a cohort's merge rate built partly on
  // rerouted work reads the recorded move mix beside it. Each member
  // contributes once per recorded word; the blocking codes dedupe
  // per member however the claim's list overlaps, the same rule the
  // sibling's market_rejected_reasons keeps, and a recorded empty
  // list (`[]`, the market's "nothing blocked it" verdict) plus
  // batch_claim rows' absent field stay out of lane_blocked like
  // router.weight-proposals' lane_blocked_known gates them. Advisory
  // only — none of it feeds the weight; the same per-group fold
  // router.weight-proposals applies.
  if (o.claimed) c.claimedKnown++;
  if (o.lane_override !== null) {
    c.laneOverridesKnown++;
    incrementTally(c.laneOverrideReasons, o.lane_override);
    // lane_hint joins only alongside a recorded override — the pair
    // the fold sets and clears together — so this count is the
    // override cohort's left-lane coverage, the same `hinted` subset
    // foldLaneOverrideOutcomes keeps per reason cell.
    if (o.lane_hint !== null) {
      c.laneHintsKnown++;
      incrementTally(c.laneHintLabels, o.lane_hint);
    }
  }
  if (o.lane_hint_blocked_by !== null && o.lane_hint_blocked_by.length > 0) {
    c.laneBlockedKnown++;
    const blockedCodes = new Set<string>();
    for (const code of o.lane_hint_blocked_by) blockedCodes.add(code);
    for (const code of blockedCodes) incrementTally(c.laneBlockedReasons, code);
  }
  // Shadow-policy evidence: the route.shadow.v1 advisory evaluation the
  // caller joined by job id — dispatchd's deferred replay of the
  // class-failure-avoidance policy on the same route request the live
  // lane answered (metrics/route.shadow.jsonl, the journal
  // buildShadowPolicyReport folds fleet-wide). `supported` counts the
  // members whose evaluation had enough same-class outcome evidence
  // for the policy to form a pick; `disagreed` counts the members whose
  // recorded pick differed from the live lane — the count reads "the
  // fleet's own failure-avoidance replay would have rerouted this
  // work" beside the cohort's merge-rate inputs. `lanes` tallies the
  // recorded shadow_lane picks — where the policy wanted to send the
  // cohort's work — and `statuses` keeps the recorded support_status
  // vocabulary so insufficient_support and no_candidates coverage
  // reads apart from real picks. The join is the sibling report's:
  // newest record per job, repo-guarded at the call site. Advisory
  // only — the journal is observational by contract (dispatched:false,
  // the promotion gate requires prospective matched evidence) and none
  // of it feeds the weight.
  if (shadow !== null) {
    c.shadowKnown++;
    if (shadow.support_status === 'supported') c.shadowSupported++;
    if (shadow.disagreed) c.shadowDisagreed++;
    incrementTally(c.shadowStatuses, shadow.support_status);
    if (shadow.shadow_lane !== null) incrementTally(c.shadowLanes, shadow.shadow_lane);
  }
  acc.set(key, c);
}

async function readWorkMarket(runsDir: string): Promise<{
  state: Exclude<LedgerReadState, 'too-large'>; path: string;
  decisions: Map<string, RouteDecision>; rows: number; truncated: boolean;
}> {
  const path = join(runsDir, 'metrics', 'work-market.jsonl');
  // The same bounded newest-bytes tail readRouterOutcomes applies to this
  // ledger: an oversized journal reads its newest window with truncated
  // coverage instead of being refused whole and losing every join.
  const read = await readLedgerTail(path);
  if (read.state !== 'read') return { state: read.state, path, decisions: new Map(), rows: 0, truncated: false };
  const { decisions, rows } = foldRouteDecisions(read.text);
  return { state: 'read', path, decisions, rows, truncated: read.truncated };
}

/**
 * The route.shadow.jsonl advisory evaluations behind the cohort
 * `shadow` block — the same bounded newest-bytes tail the sibling
 * buildShadowPolicyReport applies (SHADOW_POLICY_LEDGER_LIMIT), so an
 * oversized journal reads its newest window with truncated coverage
 * instead of being refused whole and losing every join.
 */
async function readRouteShadow(runsDir: string): Promise<{
  state: Exclude<LedgerReadState, 'too-large'>; path: string;
  evals: Map<string, RouteShadowEval>; rows: number; truncated: boolean;
}> {
  const path = join(runsDir, SHADOW_POLICY_LEDGER_RELATIVE);
  const read = await readLedgerTail(path, SHADOW_POLICY_LEDGER_LIMIT);
  if (read.state !== 'read') return { state: read.state, path, evals: new Map(), rows: 0, truncated: false };
  const { evals, rows } = foldRouteShadow(read.text);
  return { state: 'read', path, evals, rows, truncated: read.truncated };
}

/** Dedupe keys already present in the weights journal; unreadable ledger dedupes nothing. */
async function recordedWeightKeys(runsDir: string): Promise<{ keys: Set<string>; state: LedgerReadState }> {
  const path = join(runsDir, ROUTER_WEIGHTS_RELATIVE);
  const read = await readLedgerFile(path, ROUTER_WEIGHTS_LEDGER_LIMIT);
  const keys = new Set<string>();
  if (read.state !== 'read') return { keys, state: read.state };
  for (const line of read.text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
      const row = value as Record<string, unknown>;
      if (row['schema'] !== ROUTER_WEIGHTS_SCHEMA) continue;
      const wc = str(row['work_class']);
      const lane = str(row['lane']);
      const weight = typeof row['weight'] === 'number' && Number.isFinite(row['weight']) ? row['weight'] : null;
      const n = typeof row['evidence_n'] === 'number' && Number.isSafeInteger(row['evidence_n']) ? row['evidence_n'] : null;
      if (lane !== null && weight !== null && n !== null) keys.add(dedupeKey(wc, lane, weight, n));
    } catch { /* Partial journal rows are not dedupe evidence. */ }
  }
  return { keys, state: 'read' };
}

/**
 * Folds recorded outcomes into bounded weight proposals. Read-only unless
 * `apply` is set, which appends deduplicated router.weights.v1 rows to
 * <runsDir>/metrics/router-weights.jsonl (mode 0600). Proposals are advisory:
 * no router, bandit, queue or spend path consumes the journal.
 */
export async function tuneRouterWeights(opts: RouterTuneOptions = {}): Promise<RouterTuneReport> {
  const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  if (!isAbsolute(runsDir)) throw new RangeError('runsDir must be an absolute path');
  const minSample = opts.minSample ?? ROUTER_TUNE_DEFAULT_MIN_SAMPLE;
  const maxShift = opts.maxShift ?? ROUTER_TUNE_DEFAULT_MAX_SHIFT;
  if (!Number.isSafeInteger(minSample) || minSample < 1) throw new RangeError('minSample must be a positive integer');
  if (!Number.isFinite(maxShift) || maxShift <= 0 || maxShift > 1) throw new RangeError('maxShift must be in (0, 1]');
  const now = opts.now ?? new Date();
  const generatedAt = now.toISOString();
  const seats = opts.communitySeats ?? null;
  const controller = opts.controllerQuality ?? null;
  // The controller's verdicts are standing per-lane state: index the
  // newest validated receipt per lane so each cohort joins its own
  // lane's verdict. A degraded or absent read joins nothing — the
  // report-level state tells 'unreported'/'missing'/'unreadable' apart
  // from a real 'read' with no verdicts for the lane.
  const qualityByLane = controller?.state === 'read'
    ? new Map(controller.receipts.map((r) => [r.lane, r]))
    : null;

  const [outcomeRead, market, shadow] = await Promise.all([
    readRouterOutcomes({ runsDir }),
    readWorkMarket(runsDir),
    readRouteShadow(runsDir),
  ]);

  const cohorts = new Map<string, CohortAcc>();
  let unattributed = 0;
  for (const o of outcomeRead.outcomes) {
    const decision = market.decisions.get(o.job_id);
    const workClass = o.work_class ?? decision?.work_class ?? null;
    const lane = o.lane ?? decision?.chosen_lane ?? null;
    if (lane === null) { unattributed++; continue; }
    // The sibling report's repo guard: an outcome whose recorded repo
    // differs from the evaluation's never joins — a job id recycled
    // across repos keeps its own evidence.
    const shadowEval = shadow.evals.get(o.job_id);
    accumulate(cohorts, workClass, lane, o,
      shadowEval !== undefined && (o.repo === null || o.repo === shadowEval.repo) ? shadowEval : null);
  }

  // Pool merge rate per work_class (null work_class pools as 'unclassified').
  const pools = new Map<string, { resolved: number; merged: number }>();
  for (const c of cohorts.values()) {
    const key = c.work_class ?? '';
    const p = pools.get(key) ?? { resolved: 0, merged: 0 };
    p.resolved += c.resolved;
    p.merged += c.merged;
    pools.set(key, p);
  }

  const rows: RouterTuneCohort[] = [...cohorts.values()].map((c) => {
    const pool = pools.get(c.work_class ?? '') ?? { resolved: 0, merged: 0 };
    const poolRate = pool.resolved > 0 ? r6(pool.merged / pool.resolved) : null;
    const mergeRate = c.resolved > 0 ? r6(c.merged / c.resolved) : null;
    let weight: number | null = null;
    let status: RouterTuneStatus;
    // The pool contains this cohort, so pool.resolved >= c.resolved >= minSample here.
    if (c.resolved < minSample) status = 'insufficient-evidence';
    else if (poolRate === null || poolRate === 0) status = 'zero-pool-merge-rate';
    else {
      const raw = (c.merged / c.resolved) / (pool.merged / pool.resolved);
      weight = r6(Math.min(1 + maxShift, Math.max(1 - maxShift, raw)));
      status = 'proposed';
    }
    const taskIdentity = identityCoverage(c.taskHashes);
    const promptIdentity = identityCoverage(c.promptHashes);
    const rebaseIdentity = identityCoverage(c.rebaseHashes);
    return {
      work_class: c.work_class,
      lane: c.lane,
      attempts: c.attempts,
      resolved: c.resolved,
      merged: c.merged,
      reverted: c.reverted,
      pending: c.attempts - c.resolved,
      hinted: c.hinted,
      overridden: c.overridden,
      diverged: c.diverged,
      market_decisions_known: c.marketDecisionsKnown,
      market_decisions: c.marketDecisionsKnown === 0 ? null : {
        lane_known: c.marketLaneKnown,
        lane_agree: c.marketLaneAgree,
        lane_diverge: c.marketLaneDiverge,
        lane_none: c.marketLaneNone,
        lanes: topJobs(c.marketLaneLabels, 'lane'),
        preferred_lanes: topJobs(c.marketPreferredLabels, 'lane'),
        override_reasons: topJobs(c.marketOverrideReasons, 'reason'),
        reasons_known: c.marketReasonsKnown,
        reasons: topJobs(c.marketReasonLabels, 'reason'),
        rejected_known: c.marketRejectedKnown,
        rejected_reasons: topJobs(c.marketRejectedReasons, 'reason'),
      },
      market_view_known: c.marketViewKnown,
      market_view: c.marketViewKnown === 0 ? null : {
        utilization_known: c.marketViewUtilKnown,
        utilization_mean: c.marketViewUtilKnown === 0 ? null : r6(c.marketViewUtilSum / c.marketViewUtilKnown),
        empty_rate_known: c.marketViewEmptyKnown,
        empty_rate_mean: c.marketViewEmptyKnown === 0 ? null : r6(c.marketViewEmptySum / c.marketViewEmptyKnown),
        yield_rate_known: c.marketViewYieldKnown,
        yield_rate_mean: c.marketViewYieldKnown === 0 ? null : r6(c.marketViewYieldSum / c.marketViewYieldKnown),
        latency_known: c.marketViewLatencyKnown,
        latency_s_mean: c.marketViewLatencyKnown === 0 ? null : r6(c.marketViewLatencySum / c.marketViewLatencyKnown),
        postures: topJobs(c.marketViewPostures, 'posture'),
        cost_classes: topJobs(c.marketViewCostClasses, 'cost_class'),
      },
      merge_rate: mergeRate,
      pool_resolved: pool.resolved,
      pool_merge_rate: poolRate,
      ci_first_pass_rate: c.ciKnown > 0 ? r6(c.ciTrue / c.ciKnown) : null,
      cost_per_merged_usd: c.mergedCostN > 0 ? r6(c.mergedCostSum / c.mergedCostN) : null,
      mean_wall_s: c.wallN > 0 ? r6(c.wallSum / c.wallN) : null,
      phase_times_known: c.phaseTimesKnown,
      phase_times: c.phaseTimesKnown === 0 ? null : {
        queue_wait_known: c.queueWaitKnown,
        queue_wait_s_mean: c.queueWaitKnown === 0 ? null : r6(c.queueWaitSum / c.queueWaitKnown),
        publish_wait_known: c.publishWaitKnown,
        publish_wait_s_mean: c.publishWaitKnown === 0 ? null : r6(c.publishWaitSum / c.publishWaitKnown),
        ci_wall_known: c.ciWallKnown,
        ci_wall_s_mean: c.ciWallKnown === 0 ? null : r6(c.ciWallSum / c.ciWallKnown),
        ttm_known: c.ttmKnown,
        ttm_s_mean: c.ttmKnown === 0 ? null : r6(c.ttmSum / c.ttmKnown),
      },
      cross_review_known: c.crossReviewKnown,
      cross_review: c.crossReviewKnown === 0 ? null
        : { approve: c.crossApprove, reject: c.crossReject, failed: c.crossFailed, skipped: c.crossSkipped },
      review_load_known: c.reviewLoadKnown,
      review_load: c.reviewLoadKnown === 0 ? null
        : { triggered: c.reviewLoadTriggered, refused: c.reviewLoadRefused,
            findings_mean: c.reviewLoadFindingsKnown === 0 ? null : r6(c.reviewLoadFindingsSum / c.reviewLoadFindingsKnown) },
      non_held: {
        outcomes: c.nonHeld,
        empty: c.nonHeldEmpty,
        nonzero_exit: c.nonHeldNonzeroExit,
        skipped: c.nonHeldSkipped,
        deferred: c.nonHeldDeferred,
        noop: c.nonHeldNoop,
        provider_walls: c.nonHeldProviderWalls,
        publish_inferred: c.nonHeldPublishInferred,
        defer_covered: c.nonHeldDeferCovered,
        noop_covered: c.nonHeldNoopCovered,
        failure_classes: topJobs(c.nonHeldFailureClasses, 'failure_class'),
        empty_classes: topJobs(c.nonHeldEmptyClasses, 'empty_class'),
        empty_tags: topJobs(c.nonHeldEmptyTags, 'tag'),
        task_outcomes: topJobs(c.nonHeldTaskOutcomes, 'task_outcome'),
        publish_classes: topJobs(c.nonHeldPublishClasses, 'publish_class'),
        handoff_triggers: topJobs(c.nonHeldHandoffTriggers, 'trigger'),
        handoff_lanes: topJobs(c.nonHeldHandoffLanes, 'lane'),
        handoff_targets: topJobs(c.nonHeldHandoffTargets, 'target'),
        provider_wall_triggers: topJobs(c.nonHeldProviderWallTriggers, 'trigger'),
        provider_wall_patterns: topJobs(c.nonHeldProviderWallPatterns, 'pattern'),
        provider_wall_lanes: topJobs(c.nonHeldProviderWallLanes, 'lane'),
        pool_kinds: topJobs(c.nonHeldPoolKinds, 'kind'),
        skip_reasons: topJobs(c.nonHeldSkipReasons, 'reason'),
        defer_reasons: topJobs(c.nonHeldDeferReasons, 'reason'),
        noop_reasons: topJobs(c.nonHeldNoopReasons, 'reason'),
        market: c.nonHeldMarketDecisions === 0 ? null : {
          decisions_known: c.nonHeldMarketDecisions,
          reasons_known: c.nonHeldMarketReasonsKnown,
          reasons: topJobs(c.nonHeldMarketReasonLabels, 'reason'),
          rejected: c.nonHeldMarketRejected,
          rejected_reasons: topJobs(c.nonHeldMarketRejectedReasons, 'reason'),
          lanes_known: c.nonHeldMarketLaneKnown,
          lanes: topJobs(c.nonHeldMarketLaneLabels, 'lane'),
          lane_agree: c.nonHeldMarketLaneAgree,
          lane_diverge: c.nonHeldMarketLaneDiverge,
          preferred_known: c.nonHeldMarketPreferredKnown,
          preferred: topJobs(c.nonHeldMarketPreferredLabels, 'lane'),
          overrides: c.nonHeldMarketOverrides,
          override_reasons: topJobs(c.nonHeldMarketOverrideReasons, 'reason'),
        },
        merge_queue: c.nonHeldMergeQueueKnown === 0 ? null : {
          known: c.nonHeldMergeQueueKnown,
          blocked: c.nonHeldMergeQueueBlocked,
          blocked_reasons: topJobs(c.nonHeldMergeQueueBlockedReasons, 'reason'),
          check_failures: c.nonHeldMergeQueueCheckFailures,
          required_check_failures: c.nonHeldMergeQueueRequiredCheckFailures,
          checks_passed: c.nonHeldMergeQueueChecksPassed,
          conflicts: c.nonHeldMergeQueueConflicts,
          retries: c.nonHeldMergeQueueRetries,
          recuts: c.nonHeldMergeQueueRecuts,
        },
      },
      held_environment: c.heldHandoffs === 0 && c.heldProviderWalls === 0 && c.heldPoolThrottles === 0 ? null : {
        handoffs_known: c.heldHandoffs,
        handoff_triggers: topJobs(c.heldHandoffTriggers, 'trigger'),
        handoff_lanes: topJobs(c.heldHandoffLanes, 'lane'),
        handoff_targets: topJobs(c.heldHandoffTargets, 'target'),
        provider_walls_known: c.heldProviderWalls,
        provider_wall_triggers: topJobs(c.heldProviderWallTriggers, 'trigger'),
        provider_wall_patterns: topJobs(c.heldProviderWallPatterns, 'pattern'),
        provider_wall_lanes: topJobs(c.heldProviderWallLanes, 'lane'),
        pool_throttles_known: c.heldPoolThrottles,
        pool_kinds: topJobs(c.heldPoolKinds, 'kind'),
      },
      merge_queue_known: c.mergeQueueKnown,
      merge_queue: c.mergeQueueKnown === 0 ? null : {
        blocked: c.mergeQueueBlocked,
        blocked_reasons: topJobs(c.mergeQueueBlockedReasons, 'reason'),
        check_failures: c.mergeQueueCheckFailures,
        required_check_failures: c.mergeQueueRequiredCheckFailures,
        checks_passed: c.mergeQueueChecksPassed,
        conflicts: c.mergeQueueConflicts,
        retries: c.mergeQueueRetries,
        recuts: c.mergeQueueRecuts,
      },
      red_master_known: c.redMasterKnown,
      red_master: c.redMasterKnown === 0 ? null : {
        unresolved: c.redMasterUnresolved,
        minutes_to_fix_mean: c.redMasterFixKnown === 0 ? null : r6(c.redMasterFixSum / c.redMasterFixKnown),
      },
      launch_failures_known: c.launchFailuresKnown,
      launch_failures: c.launchFailuresKnown === 0 ? null : {
        reasons: topJobs(c.launchFailReasons, 'reason'),
        classes: topJobs(c.launchFailClasses, 'class'),
        actions: topJobs(c.launchFailActions, 'action'),
        attempt_known: c.launchFailAttemptKnown,
        attempt_mean: c.launchFailAttemptKnown === 0 ? null : r6(c.launchFailAttemptSum / c.launchFailAttemptKnown),
      },
      dupcheck_known: c.dupcheckKnown,
      dupcheck: c.dupcheckKnown === 0 ? null : {
        actions: topJobs(c.dupcheckActions, 'action'),
        tags: topJobs(c.dupcheckTags, 'tag'),
      },
      launch_probe_known: c.launchProbeKnown,
      launch_probe: c.launchProbeKnown === 0 ? null : {
        measured: c.launchProbeMeasured,
        peak_processes_known: c.launchPeakProcKnown,
        peak_processes_mean: c.launchPeakProcKnown === 0 ? null : r6(c.launchPeakProcSum / c.launchPeakProcKnown),
        mean_cpu_pct_known: c.launchMeanCpuKnown,
        mean_cpu_pct_mean: c.launchMeanCpuKnown === 0 ? null : r6(c.launchMeanCpuSum / c.launchMeanCpuKnown),
        peak_cpu_pct_known: c.launchPeakCpuKnown,
        peak_cpu_pct_mean: c.launchPeakCpuKnown === 0 ? null : r6(c.launchPeakCpuSum / c.launchPeakCpuKnown),
      },
      launch_vitals_known: c.launchVitalsKnown,
      launch_vitals: c.launchVitalsKnown === 0 ? null : {
        mem_free_known: c.launchMemFreeKnown,
        mem_free_pct_mean: c.launchMemFreeKnown === 0 ? null : r6(c.launchMemFreeSum / c.launchMemFreeKnown),
        swap_known: c.launchSwapKnown,
        swap_gb_mean: c.launchSwapKnown === 0 ? null : r6(c.launchSwapSum / c.launchSwapKnown),
        pressured: c.launchPressured,
      },
      pool_vitals_known: c.poolVitalsKnown,
      pool_vitals: c.poolVitalsKnown === 0 ? null : {
        mem_free_known: c.poolMemFreeKnown,
        mem_free_pct_mean: c.poolMemFreeKnown === 0 ? null : r6(c.poolMemFreeSum / c.poolMemFreeKnown),
        swap_known: c.poolSwapKnown,
        swap_gb_mean: c.poolSwapKnown === 0 ? null : r6(c.poolSwapSum / c.poolSwapKnown),
        pressured: c.poolPressured,
      },
      usage_known: c.usageKnown,
      usage: c.usageKnown === 0 ? null : {
        tokens_known: c.tokensKnown,
        tokens_total_mean: c.tokensKnown === 0 ? null : r6(c.tokensSum / c.tokensKnown),
        token_mix_known: c.tokenMixKnown,
        token_fresh_input_share_mean: c.tokenMixKnown === 0 ? null : r6(c.tokenFreshSum / c.tokenMixKnown),
        token_cache_read_share_mean: c.tokenMixKnown === 0 ? null : r6(c.tokenReadSum / c.tokenMixKnown),
        token_cache_write_share_mean: c.tokenMixKnown === 0 ? null : r6(c.tokenWriteSum / c.tokenMixKnown),
        token_output_share_mean: c.tokenMixKnown === 0 ? null : r6(c.tokenOutSum / c.tokenMixKnown),
        acus_known: c.acusKnown,
        acus_mean: c.acusKnown === 0 ? null : r6(c.acusSum / c.acusKnown),
        pool_pct_used_known: c.poolPctKnown,
        pool_pct_used_mean: c.poolPctKnown === 0 ? null : r6(c.poolPctSum / c.poolPctKnown),
        modeled_cost_known: c.modeledCostKnown,
        modeled_cost_usd_mean: c.modeledCostKnown === 0 ? null : r6(c.modeledCostSum / c.modeledCostKnown),
        usage_missing_known: c.usageMissingKnown,
        diff_files_known: c.diffFilesKnown,
        diff_files_mean: c.diffFilesKnown === 0 ? null : r6(c.diffFilesSum / c.diffFilesKnown),
        diff_lines_known: c.diffLinesKnown,
        diff_lines_mean: c.diffLinesKnown === 0 ? null : r6(c.diffLinesSum / c.diffLinesKnown),
      },
      usage_sources_known: c.usageSourcesKnown,
      usage_sources: c.usageSourcesKnown === 0 ? null : topJobs(c.usageSourceLabels, 'usage_source'),
      passk_known: c.passkKnown,
      passk_mean: c.passkKnown === 0 ? null : r6(c.passkSum / c.passkKnown),
      repos_known: c.reposKnown,
      repos: c.reposKnown === 0 ? null : topJobs(c.repoLabels, 'repo'),
      node_outcomes_known: c.nodeOutcomes,
      node_verdicts: c.nodeOutcomes === 0 ? null : topJobs(c.nodeVerdicts, 'verdict'),
      session_pool_outcomes_known: c.sessionPoolOutcomes,
      session_pool_verdicts: c.sessionPoolOutcomes === 0 ? null : topJobs(c.sessionPoolVerdicts, 'verdict'),
      recovery_children_known: c.recoveryChildren,
      recovery_reasons: c.recoveryChildren === 0 ? null : topJobs(c.recoveryReasons, 'reason'),
      spawned_recovery_known: c.spawnedRecoveries,
      models_known: c.modelsKnown,
      models: c.modelsKnown === 0 ? null : topJobs(c.modelLabels, 'model'),
      tiers_known: c.tiersKnown,
      tiers: c.tiersKnown === 0 ? null : topJobs(c.tierLabels, 'tier'),
      sublanes_known: c.sublanesKnown,
      sublanes: c.sublanesKnown === 0 ? null : topJobs(c.sublaneLabels, 'sublane'),
      batch_members_known: c.batchMembers,
      batch_size_known: c.batchSizeKnown,
      batch_size_mean: c.batchSizeKnown === 0 ? null : r6(c.batchSizeSum / c.batchSizeKnown),
      areas_known: c.areasKnown,
      areas: c.areasKnown === 0 ? null : topJobs(c.areaLabels, 'area'),
      experiment_arms_known: c.experimentArmsKnown,
      experiment_arms: rankArmCells(c.experimentArmCells),
      task_hash_known: taskIdentity.known,
      task_hash_repeat_jobs: taskIdentity.repeatJobs,
      prompt_hash_known: promptIdentity.known,
      prompt_hash_repeat_jobs: promptIdentity.repeatJobs,
      rebase_hash_known: rebaseIdentity.known,
      rebase_hash_repeat_jobs: rebaseIdentity.repeatJobs,
      base_sha_known: c.baseShaKnown,
      claimed_known: c.claimedKnown,
      lane_overrides_known: c.laneOverridesKnown,
      lane_override_reasons: topJobs(c.laneOverrideReasons, 'reason'),
      lane_hints_known: c.laneHintsKnown,
      lane_hints: topJobs(c.laneHintLabels, 'lane'),
      lane_blocked_known: c.laneBlockedKnown,
      lane_blocked_reasons: topJobs(c.laneBlockedReasons, 'reason'),
      shadow_known: c.shadowKnown,
      shadow: c.shadowKnown === 0 ? null : {
        supported: c.shadowSupported,
        disagreed: c.shadowDisagreed,
        lanes: topJobs(c.shadowLanes, 'lane'),
        statuses: topJobs(c.shadowStatuses, 'status'),
      },
      controller_quality: qualityByLane?.get(c.lane) ?? null,
      weight,
      status,
    };
  });
  rows.sort((a, b) =>
    (a.work_class ?? '') === (b.work_class ?? '')
      ? a.lane.localeCompare(b.lane)
      : (a.work_class ?? '') < (b.work_class ?? '') ? -1 : 1);

  const weights: RouterWeightProposal[] = rows.flatMap((c) =>
    c.weight === null ? [] : [{
      schema: ROUTER_WEIGHTS_SCHEMA,
      work_class: c.work_class,
      lane: c.lane,
      weight: c.weight,
      evidence_n: c.resolved,
      updated_at: generatedAt,
    }]);

  let applied: RouterTuneApplied | null = null;
  if (opts.apply === true && weights.length > 0) {
    const metricsDir = join(runsDir, 'metrics');
    await mkdir(metricsDir, { recursive: true, mode: 0o700 });
    const prior = await recordedWeightKeys(runsDir);
    const fresh = weights.filter((w) =>
      !prior.keys.has(dedupeKey(w.work_class, w.lane, w.weight, w.evidence_n)));
    if (fresh.length > 0) {
      const path = join(runsDir, ROUTER_WEIGHTS_RELATIVE);
      await appendFile(path, fresh.map((w) => `${JSON.stringify(w)}\n`).join(''), { mode: 0o600 });
      applied = { path, appended: fresh.length, deduplicated: weights.length - fresh.length, prior_state: prior.state };
    } else {
      applied = { path: join(runsDir, ROUTER_WEIGHTS_RELATIVE), appended: 0, deduplicated: weights.length, prior_state: prior.state };
    }
  }

  return {
    schema: ROUTER_TUNE_REPORT_SCHEMA,
    advisory: true,
    generated_at: generatedAt,
    runs_dir: runsDir,
    parameters: { min_sample: minSample, max_shift: maxShift },
    inputs: {
      outcomes: {
        state: outcomeRead.state,
        path: outcomeRead.path,
        outcomes: outcomeRead.outcomes.length,
        malformed_rows: outcomeRead.malformed_rows,
        unattached_rows: outcomeRead.unattached_rows,
        ambiguous_urls: outcomeRead.ambiguous_urls,
        truncated: outcomeRead.truncated,
      },
      work_market: {
        state: market.state,
        path: market.path,
        route_decision_rows: market.rows,
        truncated: market.truncated,
      },
      route_shadow: {
        state: shadow.state,
        path: shadow.path,
        shadow_rows: shadow.rows,
        truncated: shadow.truncated,
      },
      evidence: {
        eval: outcomeRead.eval_state,
        spend: { state: outcomeRead.spend_state, truncated: outcomeRead.spend_truncated },
        market: { state: outcomeRead.market_state, truncated: outcomeRead.market_truncated },
        empty_tags: { state: outcomeRead.empty_tag_state, truncated: outcomeRead.empty_tag_truncated },
        dupcheck: { state: outcomeRead.dupcheck_state, truncated: outcomeRead.dupcheck_truncated },
        merge_events: { state: outcomeRead.merge_events_state, truncated: outcomeRead.merge_events_truncated },
        red_master: { state: outcomeRead.red_master_state, truncated: outcomeRead.red_master_truncated },
        revert_ledger: outcomeRead.revert_ledger_state,
        authority: outcomeRead.authority_state,
        reward: { state: outcomeRead.reward_state, truncated: outcomeRead.reward_truncated },
        launch_cost: { state: outcomeRead.launch_cost_state, truncated: outcomeRead.launch_cost_truncated },
        cross_review: { state: outcomeRead.cross_review_state, truncated: outcomeRead.cross_review_truncated },
        review_signal: { state: outcomeRead.review_signal_state, truncated: outcomeRead.review_signal_truncated },
        job_cost: { state: outcomeRead.job_cost_state, truncated: outcomeRead.job_cost_truncated },
      },
    },
    unattributed_outcomes: unattributed,
    cohorts: rows,
    weights,
    applied,
    // Community seats are an independent journal, not a jobs-ledger join:
    // they report whenever the caller supplied a read, even when the jobs
    // ledger itself was unavailable — the same rule
    // router.weight-proposals applies.
    community_seats_state: (seats?.state ?? 'unreported') as RouterTuneReport['community_seats_state'],
    community_seats_truncated: seats?.state === 'read' ? seats.truncated : false,
    community_seats_ignored: seats?.state === 'read' ? seats.ignored_rows : null,
    community_seats_window_days: seats?.state === 'read' ? seats.window_days : null,
    community_seats: seats?.state === 'read' ? seats.seats : null,
    community_seats_areas: seats?.state === 'read' ? seats.areas : null,
    community_seats_coverage: seats?.state === 'read' ? seats.coverage : null,
    // The controller-quality read is independent of the jobs ledger like
    // the community seats: the verdicts report whenever the caller
    // supplied a read, even when the outcome fold found no usable jobs
    // ledger — the same rule router.weight-proposals applies.
    controller_quality_state: (controller?.state ?? 'unreported') as RouterTuneReport['controller_quality_state'],
    controller_quality: controller?.state === 'read' ? controller.receipts : null,
    controller_quality_invalid_rows: controller?.state === 'read' ? controller.invalid_rows : null,
  };
}
