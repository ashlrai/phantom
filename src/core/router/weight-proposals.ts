import { z } from 'zod';

import type {
  CommunityAreaTally,
  CommunitySeatOutcome,
  CommunitySeatsCoverage,
  CommunitySeatsState,
  OutsidePrCommunitySeatsRead,
} from './community-seats.js';
import type { ControllerQualityRead, ControllerQualityReceipt, ControllerQualityState } from './controller-quality.js';
import { rankTallyEntries, type RouterOutcome, type RouterOutcomeRead } from './outcomes.js';
import { MEMORY_GUARD } from '../resources/lane-autopilot.js';

// Advisory router-weight proposals from recorded outcomes. Recovered from the pure proposal slice of
// PR #6794 (head f9e484e87ec2d01f155cc280e818d2e98519dbe7, src/core/router/tune.ts). Math only: no I/O,
// no weights.json, no applyRouterWeights. Nothing here changes live routing, rank or admission.

const ROUTER_WEIGHT_PROPOSAL_SOURCE = {
  pr: 6794,
  head_sha: 'f9e484e87ec2d01f155cc280e818d2e98519dbe7',
  recovered_from: 'src/core/router/tune.ts#proposeRouterWeights',
} as const;
const ROUTER_WEIGHT_BASELINE = 0.5;
const ROUTER_WEIGHT_DEFAULT_MIN_SAMPLES = 20;
const ROUTER_WEIGHT_DEFAULT_MAX_SHIFT = 0.1;

// Mirrors the documented route-ID shape. Not imported from src/core/routing/** (Tier-1 protected).
const ROUTE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const isRouteId = (v: unknown): v is string =>
  typeof v === 'string' && ROUTE_ID.test(v) && v.toLowerCase() !== 'unknown';
const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const topJobs = <K extends string>(
  map: ReadonlyMap<string, number>,
  field: K,
  limit = 10,
): Array<Record<K, string> & { jobs: number }> =>
  rankTallyEntries(map, limit, (key, jobs) => ({ [field]: key, jobs }) as Record<K, string> & { jobs: number });

export interface RouterWeightBaseline { work_class: string; lane: string; weight: number }

/**
 * Per-group outcome quality folded from the same known cohort the weight
 * decision uses. Every figure carries its own coverage count; a signal with
 * no recorded evidence reports null, never zero. The weight math still moves
 * on held-merge rate alone — this block only reports the other signals the
 * ledger already records so an operator sees merge quality (CI retries,
 * review load, cost, wall time, merge latency, queue-admission wait, CI
 * wall, publish-station wait, launch host posture, token usage, eval
 * pass^k) before applying anything.
 */
export interface RouterWeightEvidence {
  /** Group outcomes carrying a recorded CI first-pass verdict. */
  ci_first_pass_known: number;
  /** ci_first_pass===true over ci_first_pass_known; null when no verdict was recorded. */
  ci_first_pass_rate: number | null;
  /** Group outcomes carrying a joined cross_review verdict. */
  cross_review_known: number;
  /** Newest recorded cross-review verdict counts across those outcomes; null when none recorded. */
  cross_review: { approve: number; reject: number; failed: number; skipped: number } | null;
  /** Group outcomes carrying a joined review_load observation. */
  review_load_known: number;
  /**
   * Newest recorded Devin review-gate observation tallies across those
   * outcomes — `triggered`/`refused` gate-state counts plus the mean
   * journaled devin-bot findings count over the observations that
   * recorded one (`findings_mean` null when every joined observation's
   * fetch failed or refused). Advisory producer-side load context like
   * cross_review: how much automated review the group's PRs attracted,
   * never what became of the findings and never the weight.
   */
  review_load: { triggered: number; refused: number; findings_mean: number | null } | null;
  /** Group outcomes with a recorded cost_usd. */
  cost_known: number;
  /** Mean cost_usd over cost_known; null when no outcome recorded a cost. */
  cost_usd_mean: number | null;
  /** Group outcomes with a recorded wall_s. */
  wall_known: number;
  /** Mean wall_s over wall_known; null when no outcome recorded wall time. */
  wall_s_mean: number | null;
  /** Group outcomes whose standing merge verdict recorded opened-to-merged seconds. */
  ttm_known: number;
  /** Mean recorded ttm_s over ttm_known; null when no merge recorded one. */
  ttm_s_mean: number | null;
  /** Group outcomes with a recorded queue-admission wait (arrival stamp to first dispatch). */
  queue_wait_known: number;
  /** Mean recorded queue_wait_s over queue_wait_known; null when none recorded. */
  queue_wait_s_mean: number | null;
  /** Group outcomes whose jobs ledger recorded exactly one ci_start/ci_complete pair. */
  ci_wall_known: number;
  /** Mean recorded ci_wall_s over ci_wall_known; null when none recorded. */
  ci_wall_s_mean: number | null;
  /** Group outcomes whose jobs ledger recorded exactly one finish/publish boundary pair. */
  publish_wait_known: number;
  /** Mean recorded publish_wait_s over publish_wait_known; null when none recorded. */
  publish_wait_s_mean: number | null;
  /**
   * Group outcomes (the known cohort) whose standing dispatch claim
   * recorded lane-hint blocking codes — a non-empty
   * `lane_hint_blocked_by`. The market's recorded empty list (`[]`,
   * written when the preferred lane was unknown or merely outranked
   * rather than rejected) is its "nothing blocked it" verdict and does
   * not count here. `lane_blocked_reasons` tallies the recorded codes
   * over the same cohort — `quota_exhausted`, `saturated`, `held`,
   * `lower_rank`, `hysteresis_*` — most jobs first, so a lane whose
   * hinted work keeps losing to capacity or rank shows the blocking
   * mix behind its off-hint share. Null when no outcome recorded
   * codes — never zero-filled.
   */
  lane_blocked_known: number;
  lane_blocked_reasons: { reason: string; jobs: number }[] | null;
  /** Group outcomes with a recorded finish-row tokens_total. */
  tokens_known: number;
  /** Mean recorded tokens_total over tokens_known; null when no outcome recorded usage. */
  tokens_total_mean: number | null;
  /**
   * Group outcomes (the known cohort) carrying a complete recorded
   * token breakdown — `tokens_in`/`tokens_out`/`tokens_cache_read`/
   * `tokens_cache_write` all non-null and non-negative against a
   * positive `tokens_total` with `cache_read + cache_write <=
   * tokens_in` holding, the same validity rule the token-mix
   * outcome fold applies. The four share means each divide by this
   * count and stay null when it is zero — a group whose jobs
   * recorded only `tokens_total` (the tokens-line meter writes no
   * breakdown) contributes tokens_known coverage but no mix
   * evidence. Shares are fractions of the recorded total: fresh
   * input is `tokens_in - cache_read - cache_write`, so cache reads
   * bill at a fraction of fresh input on the metered lanes and two
   * groups' equal token totals can be very different effective
   * costs — advisory context like every other evidence field,
   * never the weight.
   */
  token_mix_known: number;
  /** Mean fresh-input share `(tokens_in - tokens_cache_read - tokens_cache_write) / tokens_total` over token_mix_known; null when token_mix_known is zero. */
  token_fresh_input_share_mean: number | null;
  /** Mean cache-read share `tokens_cache_read / tokens_total` over token_mix_known; null when token_mix_known is zero. */
  token_cache_read_share_mean: number | null;
  /** Mean cache-write share `tokens_cache_write / tokens_total` over token_mix_known; null when token_mix_known is zero. */
  token_cache_write_share_mean: number | null;
  /** Mean output share `tokens_out / tokens_total` over token_mix_known; null when token_mix_known is zero. */
  token_output_share_mean: number | null;
  /** Group outcomes carrying an advisory passk score. */
  passk_known: number;
  /** Mean passk over passk_known; null when no outcome carried a score. */
  passk_mean: number | null;
  /**
   * Group outcomes with a recorded finish-row `acus` figure — the Devin
   * lane's billed ACU spend, the only cost evidence subscription lanes
   * record. A different unit than cost_usd: the two means never mix.
   */
  acus_known: number;
  /** Mean recorded acus over acus_known; null when none recorded. */
  acus_mean: number | null;
  /**
   * Group outcomes with a recorded subscription-pool percentage-point
   * figure — the reward-signals ledger's `cost.pctUsedDelta`, the only
   * per-job subscription-quota cost evidence (subscription lanes record
   * no cost_usd and acus covers only the Devin lane's ACU spend). A
   * different unit than both: the three means never mix.
   */
  pool_pct_used_known: number;
  /** Mean recorded pool_pct_used over pool_pct_used_known; null when none recorded. */
  pool_pct_used_mean: number | null;
  /**
   * Group outcomes with a recorded modeled_cost_usd — the
   * job-cost-model ledger's summed modeled spend estimate per job
   * (subscription lanes' only per-job dollar figure; the metered
   * lane's realSpendUsd duplicates cost_usd and is never joined).
   * A modeled estimate, not billed spend: a different unit than
   * cost_usd, acus and pool_pct_used — the means never mix, and the
   * figure never feeds the held-merge weight.
   */
  modeled_cost_known: number;
  /** Mean recorded modeled_cost_usd over modeled_cost_known; null when none recorded. */
  modeled_cost_usd_mean: number | null;
  /**
   * Group outcomes carrying a recorded launch-cost probe verdict —
   * launch-cost.jsonl's fleet.launch-cost.v1 rows joined as
   * `launch_cost_status`: the fleet's first-minute process/CPU
   * measurement for the job's launch attempt (`measured` full window,
   * `partial` shorter coverage, `unknown` probe ran but recorded
   * nothing). `launch_cost_measured` counts the `measured` rows inside
   * the same cohort — the subset whose figures are full-window
   * evidence rather than partial coverage. `launch_peak_processes_mean`,
   * `launch_cpu_pct_mean` and `launch_cpu_pct_peak_mean` are the mean
   * recorded first-minute peak process count and mean/peak CPU
   * (percent of one core) over the outcomes that recorded each figure;
   * null when none did — a different unit than cost_usd, acus and
   * pool_pct_used, never summed with them.
   */
  launch_cost_known: number;
  launch_cost_measured: number;
  launch_peak_processes_mean: number | null;
  launch_cpu_pct_mean: number | null;
  launch_cpu_pct_peak_mean: number | null;
  /**
   * Group outcomes (the known cohort) whose standing launch receipt
   * recorded a usable host free-memory percentage — jobs.jsonl `launch`
   * rows' `mem_free_pct` joined as `launch_mem_free_pct` (bounded
   * [0,100]): the fleet's own memory_pressure reading at the tick that
   * dispatched the job, the environmental sibling of the launch-cost
   * probe's first-minute CPU/process figures. `launch_mem_free_pct_mean`
   * is the mean over `launch_mem_free_known`; null when none recorded.
   * `launch_swap_known`/`launch_swap_gb_mean` are the same coverage and
   * mean for the receipt's `swap_gb` (non-negative GB used) — a
   * different unit than every cost figure, never summed with them.
   * The pair describes the dispatching host: lanes whose work runs off
   * this machine (cloud executors, node-pool and remote rows that
   * carry no readings) keep both null, and batch members read null
   * because they never get their own `launch` rows — the shared
   * RQ-BATCH-* wrapper's receipt keys to the wrapper job — coverage,
   * never a guessed posture. `launch_pressured` counts the same
   * cohort's outcomes
   * whose recorded vitals crossed a severe leg — free below
   * MEMORY_GUARD.lowFreePct or swap above MEMORY_GUARD.swapBackstopGb,
   * the same lines the launch-pressure backlog's pressured cohort
   * applies — so a group's held-merge rate resting on launches the
   * fleet's own guard called severe reads differently than one built
   * on headroom dispatches. Advisory context like every other
   * evidence field, never the weight.
   */
  launch_mem_free_known: number;
  launch_mem_free_pct_mean: number | null;
  launch_swap_known: number;
  launch_swap_gb_mean: number | null;
  launch_pressured: number;
  /**
   * Group outcomes (the known cohort) carrying the fleet's recorded
   * classified launch-death receipt — dispatchd's `launch_failed`
   * rows joined as `launch_fail_reason`/`launch_fail_class`/
   * `launch_fail_action`/`launch_fail_attempt`. The outcome fold keeps
   * the newest recognized row and a later successful launch does not
   * supersede it, so a resolved job still carries the recorded death
   * of an earlier attempt — launch churn the group's held-merge tally
   * otherwise hides: a cohort whose merges each burned recorded
   * launch failures reads differently than one built on first-try
   * launches. `launch_fail_reasons`/`launch_fail_classes`/
   * `launch_fail_actions` tally the recorded reason, retryability
   * class and retry/give_up action over the same cohort, most jobs
   * first — class and action join only inside their closed
   * vocabularies, matching the unknown cohort's
   * `unknown_launch_fail_*` tallies. `launch_fail_attempt_known`/
   * `launch_fail_attempt_mean` keep the receipt's recorded cumulative
   * failure count under the job+prompt key as coverage and mean —
   * the retry-depth figure — null when no receipt recorded one,
   * never a zeroed depth. Advisory context like every other evidence
   * field, never the weight.
   */
  launch_failures_known: number;
  launch_fail_reasons: { reason: string; jobs: number }[] | null;
  launch_fail_classes: { class: string; jobs: number }[] | null;
  launch_fail_actions: { action: string; jobs: number }[] | null;
  launch_fail_attempt_known: number;
  launch_fail_attempt_mean: number | null;
  /** Group outcomes with a recorded finish-row `diff_files` count. */
  diff_files_known: number;
  /** Mean recorded diff_files over diff_files_known; null when none recorded. */
  diff_files_mean: number | null;
  /** Group outcomes with a recorded finish-row `diff_lines` count. */
  diff_lines_known: number;
  /** Mean recorded diff_lines over diff_lines_known; null when none recorded. */
  diff_lines_mean: number | null;
  /**
   * Group outcomes carrying a recorded `usage_missing` label — finishes
   * whose usage stayed unknowable, with the ledger's own capture-gap
   * reason. A coverage count only; the reason tally lives at set level.
   */
  usage_missing_known: number;
  /**
   * Group outcomes (the known cohort) whose newest dispatch claim left
   * its recorded lane hint — the market's `resource_fit` /
   * `unknown_preference` / `preferred_lane_fallback` override or a
   * `batch_session` move, per the claim/batch_claim rows the outcome
   * fold carries as `lane_override`. A lane absorbing fallback work
   * shows its off-hint share here, so a merge rate built partly on
   * rerouted jobs reads differently than one built on preferred
   * assignments. `lane_override_reasons` tallies the recorded reason
   * codes over the same cohort, most jobs first; null when no outcome
   * recorded an override — never zero-filled.
   */
  lane_overrides_known: number;
  lane_override_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) whose newest work-market
   * route_decision recorded a non-empty `rejected_lanes` list — the
   * market's per-lane rejection record joined as `market_rejected`.
   * `market_rejected_reasons` tallies the recorded rejection codes over
   * the same cohort — each job contributes each code once however many
   * lanes rejected it for it (`quota_exhausted`, `saturated`, `held`,
   * `provider_backoff`, `cost_class_*`, the `unavailable` verdicts,
   * `hysteresis_*`, `lower_rank`) — most jobs first, so a cohort whose
   * decisions kept bouncing off capacity or rank shows the blocking
   * mix behind its routing. Null when no outcome recorded rejections —
   * never zero-filled.
   */
  market_rejected_known: number;
  market_rejected_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) carrying any recorded work-market
   * route_decision verdict — the market's per-job routing decision
   * joined as `market_lane`/`market_preferred`/`market_override`/
   * `market_reasons`/`market_rejected` (all five come from the job's
   * newest decision row, so any recorded field means a decision named
   * the job; a decision whose every field failed to parse is
   * indistinguishable from none and stays uncounted). `market_lane_known`
   * counts the subset whose decision recorded a chosen lane;
   * `market_lane_agree` counts those whose chosen lane equals the lane
   * the job actually ran — the group key, the claim rows' lane a later
   * hysteresis release, batch move or lane change can legitimately
   * diverge from the market's pick — and `market_lane_diverge` the
   * rest, so a lane whose merges rest partly on off-decision arrivals
   * shows the recorded split. `market_lane_none` counts decisions that
   * chose no lane (`no_runnable_lane`, `global_admission`,
   * `invalid_requirements`) yet the job still ran — work that reached
   * its merge verdict with no market placement at all.
   * `market_lanes` tallies the recorded chosen lanes over the
   * `market_lane_known` cohort, most jobs first — the lanes the market
   * sent work that ended up running here. Advisory context like
   * `lane_overrides_known`: it shows where the group's merge evidence
   * came from, never the weight. All stay 0 or null when the market
   * ledger was not read or no outcome carried a decision — a real
   * measurement, matching the other `*_known` conventions.
   */
  market_decisions_known: number;
  market_lane_known: number;
  market_lane_agree: number;
  market_lane_diverge: number;
  market_lane_none: number;
  market_lanes: { lane: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) whose newest route_decision
   * recorded a `preferred_lane` — the job's declared lane hint the
   * market evaluated (an open hint records null inside the decision
   * and contributes nothing). `market_preferred` tallies the recorded
   * hint lanes over the same cohort, most jobs first — which lanes
   * the group's decided work declared, the hint side of the
   * (`market_preferred` → `market_lane`) pair the chosen-lane
   * tallies above only show the far end of. Null when no outcome
   * recorded a hint — never zero-filled.
   */
  market_preferred_known: number;
  market_preferred: { lane: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) whose newest route_decision
   * recorded an override verdict — `market_override`, the market's
   * own `resource_fit`/`unknown_preference`/`preferred_lane_fallback`
   * reason for picking a lane other than the job's preferred hint:
   * the decision-side sibling of the claim-side `lane_override`
   * tally, on the same jobs whose chosen-lane agree/diverge split
   * `market_lane_*` already reports. `market_override_reasons` tallies
   * the recorded override codes over the same cohort, most jobs
   * first. Null when no outcome recorded an override — never
   * zero-filled.
   */
  market_overrides_known: number;
  market_override_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) whose newest route_decision
   * recorded a non-empty `reason_codes` list — the market's own
   * verdict for why the decision resolved as it did (`preferred_lane`/
   * `healthy_capacity` behind a chosen lane, `no_runnable_lane`,
   * `hysteresis_*` holds, `global_admission`/`invalid_requirements`).
   * `market_reasons` tallies the recorded codes over the same cohort —
   * each job contributes each code once — most jobs first, so a group
   * whose decisions kept resolving on capacity or rank shows the
   * recorded why behind its routing. Queue-side diagnostic context
   * like the other market joins: it names how the market decided the
   * group's work and never the weight. Null when no outcome recorded
   * codes — never zero-filled.
   */
  market_reasons_known: number;
  market_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) carrying the fleet's recorded
   * session-handoff advisory — dispatchd's `session_handoff_advisory`
   * provider-wall verdicts joined as `handoff_trigger`: a `rate-limit`
   * receipt that the job's run attempt died on a usage-limit wall (the
   * verdict dispatchd appends to jobs.jsonl), or a `quota-exhausted`
   * receipt that the job's lane measured zero quota (the producer's
   * other closed-vocabulary verdict — dispatchd writes it to
   * work-market.jsonl, so it joins here only if such a row lands in
   * the jobs window). `handoff_triggers` tallies the recorded trigger
   * labels over the same cohort, most jobs first — a lane whose merges
   * rest partly on provider-wall-hit runs shows the recorded mix.
   * Null when no outcome recorded an advisory — never zero-filled.
   */
  handoff_known: number;
  handoff_triggers: { trigger: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) carrying the fleet's recorded
   * provider-wall lane hold — dispatchd's `autobackoff_hold` receipts
   * joined as `provider_wall_*`: the confirmed verdict that the job's
   * finished run log tail matched a provider usage/quota or auth
   * pattern and the lane was held. `provider_wall_triggers` tallies
   * the fold's derived trigger labels (`usage-limit`, `auth-failure`)
   * over the same cohort, most jobs first — jobs whose recorded
   * pattern stayed outside the producer's mirrored tables count in
   * `provider_wall_known` but contribute no trigger label. A lane
   * whose merges rest partly on provider-walled runs shows the
   * recorded mix here. Null when no outcome recorded a hold — never
   * zero-filled.
   */
  provider_wall_known: number;
  provider_wall_triggers: { trigger: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) carrying the fleet's recorded
   * slot-throttle detection — dispatchd's `pool` receipts joined as
   * `pool_kind`: the per-tick `ratelimited()` scan's provider-limit
   * class for the job's recent error-log tail (`credits_exhausted`,
   * `usage_limit`, `model_capacity`, `rate_limit`). The receipt is
   * scan-time evidence, not a terminal verdict — a recovered run, an
   * in-flight run and a finished run whose finish row never recorded
   * `pool_error` all carry it — so `pool_kinds` tallies the recorded
   * classes over the same cohort, most jobs first, as diagnostic
   * context for how much provider-throttle exposure the group's
   * outcomes rested on. Null when no outcome recorded a detection —
   * never zero-filled.
   */
  pool_known: number;
  pool_kinds: { kind: string; jobs: number }[] | null;
  /**
   * The same pool receipts' recorded host vitals — dispatchd's `pool`
   * rows carry the scanning tick's `mem()` reading beside the
   * provider-limit class: `pool_mem_free_pct` the host free-memory
   * percentage and `pool_swap_gb` the host swap figure at detection
   * time, each joined independently as a bounded number (a malformed
   * value drops to null without discarding the recorded class, and a
   * row that recorded no readings leaves both null). The vitals are
   * detection-time environment, not a launch or terminal verdict —
   * they say how memory-pressured the host was when the group's
   * provider-limit detections fired, the same per-signal coverage and
   * means the launch-vitals fold keeps for dispatch-time posture.
   * `pool_mem_free_known`/`pool_mem_free_pct_mean` and
   * `pool_swap_known`/`pool_swap_gb_mean` are the coverage denominators
   * and means over the known cohort's pool-carrying outcomes — null
   * means, never zero-filled, when nothing recorded. `pool_pressured`
   * counts the same cohort's pool-carrying outcomes whose recorded
   * readings breached the fleet's own MEMORY_GUARD severe legs —
   * free percentage under `lowFreePct` or swap over `swapBackstopGb`,
   * the same lines `launch_pressured` applies — so a group's
   * rate_limit detections resting on a memory-pressured host read
   * differently than ones detected into headroom. Advisory context
   * like every other evidence field, never the weight.
   */
  pool_mem_free_known: number;
  pool_mem_free_pct_mean: number | null;
  pool_swap_known: number;
  pool_swap_gb_mean: number | null;
  pool_pressured: number;
  /**
   * Group outcomes (the known cohort) carrying recorded dupcheck-gate
   * evidence — the `queue.dupcheck-event.v1` rows joined as
   * `dupcheck_*`: the pre-launch duplicate check's standing decision
   * (skip/warn/launch plus its confidence) and post-hoc outcome tag
   * (already_done today). `dupcheck_actions` tallies the standing
   * decision words over the same cohort, most jobs first, and
   * `dupcheck_tags` the recorded outcome tags — a group's held-merge
   * rate built partly on warned launches or already-done-confirmed
   * empties reads differently than one the gate passed clean, so the
   * gate's recorded mix shows here as advisory context. Null when no
   * outcome recorded gate evidence — never zero-filled.
   */
  dupcheck_known: number;
  dupcheck_actions: { action: string; jobs: number }[] | null;
  dupcheck_tags: { tag: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) whose standing pull request was
   * a recorded red-master culprit — the merge pipeline's
   * red-default-branch incident journal joined as `red_master`: proof
   * the group's merge observably broke main, beside the clean
   * held-merge tally it still feeds. `red_master_unresolved` counts
   * the subset whose incident still records no fix at report time,
   * and `red_master_minutes_to_fix_mean` the mean recorded
   * detection→fix span over the resolved incidents — null when none
   * resolved, never a zeroed figure. Advisory context like every
   * other evidence field, never the weight.
   */
  red_master_known: number;
  red_master_unresolved: number;
  red_master_minutes_to_fix_mean: number | null;
  /**
   * Group outcomes (the known cohort) carrying recorded merge-queue
   * evidence — the merge-events.jsonl observations joined as
   * `merge_queue` for the job's standing PR. `merge_queue_blocked_known`
   * counts those whose recorded merge queue blocked the PR at least
   * once, and `merge_queue_blocked_reasons` tallies the distinct
   * recorded blocker codes over the same cohort — each job contributes
   * each reason once — most jobs first, so a lane whose held merges
   * rest on queue friction shows the blocking mix (`required_checks`,
   * `review`, `conflict`, `queue`, `other`) behind its merge latency.
   * `merge_queue_check_failures_known`, `merge_queue_conflicts_known`,
   * `merge_queue_retries_known` and `merge_queue_recuts_known` count the
   * same cohort's outcomes whose PR recorded at least one failed check
   * observation, merge conflict, merge-retry request or recut request —
   * post-publish queue-side friction, advisory context like every other
   * evidence field, never weight input. `merge_queue_required_check_
   * failures_known` counts the subset whose recorded check failures were
   * merge-blocking (`required: true` on the check_observed row) rather
   * than unrelated-suite noise, and `merge_queue_checks_passed_known`
   * counts those whose PR recorded the observer's `checks_passed`
   * boundary verdict — every required check known green — the positive
   * sibling of the failure tallies. All stay 0 or null when no
   * outcome recorded merge-queue evidence — never zero-filled means.
   */
  merge_queue_known: number;
  merge_queue_blocked_known: number;
  merge_queue_blocked_reasons: { reason: string; jobs: number }[] | null;
  merge_queue_check_failures_known: number;
  merge_queue_required_check_failures_known: number;
  merge_queue_checks_passed_known: number;
  merge_queue_conflicts_known: number;
  merge_queue_retries_known: number;
  merge_queue_recuts_known: number;
  /**
   * Group outcomes (the known cohort) carrying a recorded `repo` — the
   * repo the job targeted, joined by the outcome fold in the bounded
   * repo-label shape. `repos` tallies the recorded repo labels over the
   * same cohort, most jobs first — a group's merge rate built wholly on
   * one repo reads differently than one spread across the fleet, so the
   * repo mix behind the held-merge figure shows here as advisory
   * context. Null when no outcome recorded a repo — never zero-filled.
   */
  repos_known: number;
  repos: { repo: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) carrying the node runner's
   * recorded execution verdict — `phm-node-runner.v1` finish rows
   * joined as `node_outcome`: the offloaded node-pack job's terminal
   * verdict (`succeeded` pack completed and staged its result
   * artifact, `fenced` claim lease lost mid-run, `failed` pack
   * errored). Node-pack jobs produce result artifacts, not pull
   * requests, so a recorded verdict here means the job reached its
   * merge verdict through another path after a node attempt — the
   * tally shows how much of the group's held-merge evidence survived
   * node-pool execution. `node_verdicts` tallies the recorded verdict
   * words over the same cohort, most jobs first. Null when no outcome
   * recorded a verdict — never zero-filled.
   */
  node_outcomes_known: number;
  node_verdicts: { verdict: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) carrying the session pool's
   * recorded execution verdict — `fleet.session-pool.v1` finish rows
   * joined as `session_pool_outcome`: the session-pooled node-queue
   * job's terminal verdict (`completed` the attempt's run returned a
   * result reference the queue accepted, `lease-expiry` the pool
   * stopped or failed with the task still in flight and its claim
   * expires so the work becomes routable again uncompleted). Pooled
   * tasks produce queue result references, not pull requests, so a
   * recorded verdict here means the job reached its merge verdict
   * through another path after a pool attempt — the tally shows how
   * much of the group's held-merge evidence survived session-pool
   * execution, the sibling of `node_verdicts`. `session_pool_verdicts`
   * tallies the recorded verdict words over the same cohort, most
   * jobs first. Null when no outcome recorded a verdict — never
   * zero-filled.
   */
  session_pool_outcomes_known: number;
  session_pool_verdicts: { verdict: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) carrying the fleet's recorded
   * claude-recovery spawn link — jobs.jsonl `claude_recovery` rows
   * joined as `recovery_parent`/`recovery_reason` on the spawned
   * `-CR1` child and `spawned_recovery`/`spawned_recovery_child` on
   * the parent: the dispatcher's measured exit-1/empty respawn
   * verdict. `recovery_children_known` counts the cohort's recovery
   * children — retries whose merge evidence rests on a second
   * attempt, so a group's held-merge rate built partly on respawns
   * reads differently than one built on first attempts —
   * `recovery_reasons` tallies the recorded spawn causes over the
   * same children, most jobs first, and `spawned_recovery_known`
   * counts the cohort's parents that provably earned a respawn.
   * Advisory provenance like every other evidence field, never
   * weight input. All stay 0 or null when no outcome recorded a
   * spawn link — never zero-filled.
   */
  recovery_children_known: number;
  recovery_reasons: { reason: string; jobs: number }[] | null;
  spawned_recovery_known: number;
  /**
   * Group outcomes (the known cohort) carrying a recorded `model` —
   * the executor model label the job's rows stamped at launch,
   * joined by the outcome fold newest-explicit-wins like lane and
   * tier. `models` tallies the recorded model labels over the same
   * cohort, most jobs first: the group's held-merge rate pools every
   * model the lane ran, so a rate carried by one executor reads
   * differently than one spread across the lane's roster — the
   * executor mix behind the merge figure shows here as advisory
   * context, never weight input. Null when no outcome recorded a
   * model — never zero-filled.
   */
  models_known: number;
  models: { model: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) carrying a recorded `tier` —
   * the queue scope budget the job launched under, joined by the
   * outcome fold newest-explicit-wins like lane and model. `tiers`
   * tallies the recorded tier labels over the same cohort, most jobs
   * first: a group's merge evidence mixing frontier-scope runs with
   * fast-tier work reads differently than a single-tier cohort — the
   * scope mix behind the merge figure shows here as advisory context,
   * never weight input. Null when no outcome recorded a tier — never
   * zero-filled.
   */
  tiers_known: number;
  tiers: { tier: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) carrying a recorded `sublane` —
   * dispatchd's broker-share marker: `metric()` stamps the word on
   * every jobs.jsonl row for a claude-lane job whose `.base.meta`
   * declares `SUBLANE claude:fable`, the Fable orchestrator's share of
   * the claude pool spent on planning and orchestration rather than
   * catalog-model coding (the sublane-outcomes fold tallies the same
   * label per recorded word). `sublanes` tallies the recorded sublane
   * labels over the same cohort, most jobs first: the group's
   * held-merge rate pools broker-share planning work with
   * catalog-model coding under one lane key, and a fable row's `model`
   * field carries the lane's configured launch label rather than the
   * model that ran, so the sublane label is the only recorded marker
   * of which share produced the merge — the sublane mix behind the
   * merge figure shows here as advisory context, never weight input.
   * Null when no outcome recorded a sublane — never zero-filled.
   */
  sublanes_known: number;
  sublanes: { sublane: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) carrying a recorded batch-session
   * receipt — `o.batch`, the shared `RQ-BATCH-*` session id joined from
   * the member's `batch_claim`/`task_outcome` rows or its finish row's
   * `bundle` link (a later solo claim or unbundled finish clears it).
   * Batch members share one session and end through the member
   * `task_outcome` word rather than a per-member finish row, so a
   * group's held-merge rate built partly on batched work reads
   * differently than one built on solo dispatches — the batched share
   * behind the merge figure shows here as advisory context, never
   * weight input. `batch_size_known` counts the subset whose session
   * recorded its member count (`o.batch_size`, the wrapper's own
   * launch/finish `batch_size` joined through the session id — a
   * member whose session rows aged out of the retained tail
   * contributes to `batch_members_known` but no size cell) and
   * `batch_size_mean` reports the mean recorded session size over
   * that denominator — the batcher's dose axis per group. All stay 0
   * or null when no outcome recorded batch evidence — never
   * zero-filled.
   */
  batch_members_known: number;
  batch_size_known: number;
  batch_size_mean: number | null;
  /**
   * Group outcomes (the known cohort) carrying the batch claim's
   * recorded source-area label — `o.area`, the `area_of` word the
   * member's standing `batch_claim` row wrote for the shared batch
   * (`src/<a>/<b>`, `<top>/<a>`, `test/<a>` or `family:<PFX>`),
   * joined newest-claim-stands like the batch session id itself: a
   * later solo claim clears it and solo claims record no label, so
   * the count never exceeds the batched share. `areas` tallies the
   * recorded labels over the same cohort, most jobs first — the
   * code surface the group's batched merges touched shows here as
   * advisory context beside the repo mix, never the weight. Null
   * when no outcome recorded an area — never zero-filled.
   */
  areas_known: number;
  areas: { area: string; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) carrying the work market's
   * recorded lane view — the newest route_decision row's
   * `ranking_inputs` entry for the lane that ran the job, joined as
   * `o.market_view`: the lane_view() snapshot choose() sorted the
   * eligible lanes on at decision time (`empty_rate`/`yield_rate`
   * recorded 0..1 fractions, `latency_s` recorded model-latency
   * seconds, `cost_class`/`posture` bounded labels and the derived
   * `utilization` running/target ratio, plus the quota-window
   * signals `advisory_utilization`, `deadline_lead_s` and
   * `spend_down_projected_unused_pct` this block does not tally).
   * `market_view` reports the
   * group's recorded views as advisory context — a coverage count
   * and mean per numeric signal plus the `posture`/`cost_class`
   * label tallies, most jobs first — so a group's held-merge rate
   * resting on lanes the market itself read as saturated, slow or
   * costly shows the decision-time market reading behind it, never
   * the weight. A view whose entry parsed without a figure counts
   * toward `market_view_known` but no signal cell — coverage, never
   * zero-filled. Null when no known outcome carried a view.
   */
  market_view_known: number;
  market_view: {
    utilization_known: number;
    utilization_mean: number | null;
    empty_rate_known: number;
    empty_rate_mean: number | null;
    yield_rate_known: number;
    yield_rate_mean: number | null;
    latency_known: number;
    latency_s_mean: number | null;
    postures: { posture: string; jobs: number }[];
    cost_classes: { cost_class: string; jobs: number }[];
  } | null;
  /**
   * Group outcomes (the known cohort) carrying a recorded experiment
   * label — `o.ab`/`o.arm`, the router-queue line's `ab=`/`arm=`
   * attributes the TERRA-AB-1 experiment vocabulary carries,
   * dispatchd's metric() stamping them on every jobs.jsonl row it
   * writes for the job and the outcome fold joining them
   * newest-recognized-wins in the bounded job-tag shape (an `arm`
   * recorded on a row without an explicit `lane`/`pool` stays
   * untouched upstream — it may have served as the lane alias — so a
   * recorded `arm` here always came from a row that named its lane).
   * `experiment_arms` tallies the recorded `(ab, arm)` pairs over the
   * same cohort, most jobs first — the same honest key
   * foldExperimentArms uses, an arm recorded without its experiment
   * tag (or vice versa) keeping its own cell with the missing half
   * null — so a group's held-merge rate pooling an experiment's
   * control and treatment arms reads differently than a single-arm
   * cohort: the arm composition behind the merge figure shows here as
   * advisory context, never the weight. Null when no outcome
   * recorded a label — never zero-filled.
   */
  experiment_arms_known: number;
  experiment_arms: { ab: string | null; arm: string | null; jobs: number }[] | null;
  /**
   * Group outcomes (the known cohort) whose retained window still
   * carries the dispatch claim receipt — `claimed === true` on the
   * outcome fold's claim/batch_claim join. The flag is the claim
   * evidence `lane_hint`/`lane_override` cannot express: those join
   * only when the launch left its hinted lane, while an on-hint claim
   * leaves the pair null yet still claims the job. `claimed === false`
   * reads as no claim row surviving the retained tail — a coverage
   * floor, never counted — so the count measures how much of the
   * group's merge evidence provably came through a recorded dispatch
   * claim rather than market attribution alone. Advisory context,
   * never the weight; 0 is a real measurement over the retained
   * window.
   */
  claimed_known: number;
  /**
   * Group outcomes (the known cohort) carrying each recorded attempt
   * identity digest — `task_hash`/`prompt_hash`/`rebase_hash`/
   * `base_sha`, the claim_identity spread dispatchd stamps on claim
   * and empty-gate `skipped_empty` rows, joined newest-recognized-wins
   * in the bounded hex shapes (exactly 64 hex chars for the sha256
   * digests, 40-64 for the base object id). Batch members'
   * `batch_claim`/`task_outcome` rows carry no identity spread, so a
   * job claimed only through its batch session reads null — a
   * recorded floor, never a guessed identity. Each `*_known` counts
   * members carrying that digest; each `*_repeat_jobs` counts members
   * whose digest at least one other group member also recorded — the
   * same recorded identity carried by two outcomes is the fleet's
   * dedupe machinery (the empty gate's `task_empty_repeat_24h` count,
   * the prompt and rebase-request caps) failing to keep one task to
   * one attempt, so a group's merge rate computed over repeat members
   * double-counts the same work — the same repeat signal
   * foldAttemptIdentityOutcomes tallies fleet-wide, scoped to the
   * group. `base_sha` is a qualifier of the identity, not an identity
   * of its own, so it tallies coverage only and never repeats.
   * Advisory context, never the weight; every count is a real
   * measurement over the retained window — 0 means no member
   * recorded that digest, not missing evidence (the ledger read
   * already succeeded for the group to exist).
   */
  task_hash_known: number;
  task_hash_repeat_jobs: number;
  prompt_hash_known: number;
  prompt_hash_repeat_jobs: number;
  rebase_hash_known: number;
  rebase_hash_repeat_jobs: number;
  base_sha_known: number;
  /**
   * Group outcomes (the known cohort) whose standing publish verdict
   * was a reaper-inferred empty — `publish_inferred === true`, the
   * `inferred: true` tag reap-one.sh puts on the RESULT EMPTY lines
   * it inferred through the 12.1 heuristic rather than measuring.
   * The inferred verdict is the weaker evidence class reports split
   * from measured empties, so a group's merge evidence resting on
   * inferred publish verdicts reads differently than one built on
   * measured ones. Advisory context, never the weight; 0 is a real
   * measurement — `publish_inferred` is null only when
   * `publish_class` is, and the count tallies `=== true` alone.
   */
  publish_inferred: number;
}

export interface RouterWeightProposalOptions {
  /** Known (merged true/false) outcomes required before a shift is proposed. Default 20. */
  minSamples?: number;
  /** Largest move from the baseline in either direction, in (0, 1]. Default 0.1. */
  maxShift?: number;
  /** Current weights. Absent (work_class, lane) pairs start at ROUTER_WEIGHT_BASELINE. */
  baselines?: readonly RouterWeightBaseline[];
  /**
   * Fleet-controller lane-quality read (`queue/fleet-controller.json`
   * quality_receipts, see controller-quality.ts). Absent or null leaves
   * controller_quality_state 'unreported' — distinct from a missing state
   * file — and controller_quality null.
   */
  controllerQuality?: ControllerQualityRead | null;
  /**
   * Outside-PR community-seat read (`metrics/outside-pr-outcomes.jsonl`,
   * see community-seats.ts). Absent or null leaves community_seats_state
   * 'unreported' — distinct from 'missing' (no journal yet) — and
   * community_seats null. Advisory context only: outside PRs carry no
   * lane or work_class, so the tallies never enter a proposal group.
   */
  communitySeats?: OutsidePrCommunitySeatsRead | null;
}

export interface RouterWeightProposal {
  work_class: string;
  lane: string;
  status: 'proposed' | 'refused';
  reason: 'insufficient-evidence' | null;
  /** Known outcomes (merged non-null) behind this group. */
  known_n: number;
  /** Known outcomes whose merge was recorded as reverted; counted in known_n but never as a held merge. */
  reverted_n: number;
  baseline_weight: number;
  /** Equals baseline_weight when refused. Always within [0, 1]. */
  proposed_weight: number;
  shift: number;
  /** Outcome-quality signals over the same known_n cohort; advisory context, never weight input. */
  evidence: RouterWeightEvidence;
}

export interface RouterWeightProposalSet {
  proposals: RouterWeightProposal[];
  known_outcomes: number;
  unknown_outcomes: number;
  unclassified_outcomes: number;
  /**
   * Finish productivity signals inside the merged:null cohort — the same
   * classified outcomes `unknown_outcomes` counts, so these explain why the
   * merge verdict is missing rather than adding new jobs. `unknown_empty`
   * counts jobs whose newest finish recorded `empty: true` (the run produced
   * no diff); `unknown_nonzero_exit` counts jobs whose newest `exit_code`
   * was not 0 — the two overlap, since a crashed run usually diffs nothing.
   * `unknown_failure_classes` tallies the recorded failure classifications
   * (failure_class, else failure_reason, else pool_error on a finish row,
   * or the fixed reason on a launch_failed give_up receipt — the dead
   * launch's recorded cause), top entries first. `unknown_empty_classes` tallies the recorded
   * finish-row `empty_class` verdicts — dispatchd's classify_empty triage
   * (`no_diff` healthy no-op, `error` infrastructure, `unknown` capture
   * gap) — so the empty share splits the way the dispatcher's own
   * empty_error_rate does. `unknown_task_outcomes` tallies the recorded
   * batch-member `task_outcome` words — dispatchd's batcher.OUTCOMES
   * vocabulary, the member's finish boundary since batch members get no
   * per-member finish row — so a requeued member (`failed`/`deferred`/
   * `unreported`, batcher.RETRY) reads as an explained attempt instead of
   * an unresolved one, while `done`/`skipped` members still awaiting their
   * own publish verdict count in `unknown_unresolved`. `unknown_skipped`
   * counts jobs whose standing launch decision is a recorded skip-gate
   * decline — a `skipped_empty`/`precheck_skip` receipt no later dispatch
   * superseded — and `unknown_skip_reasons` tallies their recorded reason
   * labels (the empty-gate vocabulary, bounded `code` strings, and
   * `code:<n>` for gate-code-only declines, top entries first), so a job
   * the fleet chose not to launch reads as explained rather than
   * unresolved. `unknown_empty_tags` tallies the fleet's recorded empty
   * tags — the `job.empty-tag.v1` rows `phm jobs empty --record` stores in
   * metrics/empty-tags.jsonl, empty-tags.ts's closed
   * already_done/pool_cap/blocked/no_change_needed/unknown vocabulary —
   * so an empty finish reads with its recorded cause (work already on
   * master, quota exhausted, blocked on a missing tool, genuinely no
   * change needed, or the fleet's own unknown) instead of only the
   * finish row's bare empty flag. `unknown_deferred` counts jobs whose
   * standing launch decision is a recorded keep-queued verdict — a
   * `dispatch_deferred` duplicate-request receipt, a `recut_admission`
   * defer, or a `precheck_parked` park no later dispatch or decline
   * superseded — and `unknown_defer_reasons` tallies their recorded
   * reason labels (top entries first), so a job the fleet recorded
   * keeping queued reads as explained rather than unresolved, the same
   * exemption `unknown_skipped` applies. `unknown_market_reasons`
   * tallies the work market's recorded `reason_codes` for each job's
   * newest `route_decision` row — queue-side diagnostic context for why
   * the market was or was not routing the job (`no_runnable_lane`,
   * `global_admission`, `hysteresis_*`, `preferred_lane`/
   * `healthy_capacity`), never a launch decision and never a reduction
   * of `unknown_unresolved`. `unknown_node_outcomes` counts jobs
   * carrying the node runner's recorded terminal execution verdict —
   * node-pack jobs produce artifacts, not pull requests, so the
   * verdict is the job's own answer to "did the work run" and explains
   * the missing merge verdict the same way — and `unknown_node_verdicts`
   * tallies the recorded verdict words. `unknown_publish_verdicts`
   * counts jobs whose standing publish-station verdict is a recorded
   * non-PR disposition (`empty`/`archived`/`denied`/`abort_*`) — the
   * publish gate's own answer to "did a pull request get produced" —
   * and `unknown_publish_classes` tallies every recorded publish_class
   * word in the cohort, the explaining dispositions beside the
   * awaiting-merge `pr` cells and the unclassifiable `unknown` cells.
   * `unknown_launch_failures` counts jobs carrying the fleet's recorded
   * classified launch-death receipt — dispatchd's `launch_failed` rows
   * joined as `launch_fail_reason`/`launch_fail_class`/
   * `launch_fail_action`/`launch_fail_attempt` — with
   * `unknown_launch_fail_reasons`, `unknown_launch_fail_classes` and
   * `unknown_launch_fail_actions` tallying the recorded reason, class
   * and action words over the same cohort, most jobs first. The
   * receipt is attempt evidence, not a standing verdict: the fold
   * keeps the newest recognized `launch_failed` row and a later
   * successful launch does not supersede it, so a `retry` receipt is
   * transient backoff — the job requeued and its next attempt's
   * outcome is still unrecorded — and even a `give_up` receipt only
   * explains through its reason already counted in
   * `unknown_failure_classes`. Like `unknown_pool_throttles` the
   * tallies are queue-side diagnostic context: they name which
   * unexplained jobs carry a recorded launch death and what killed
   * the launch, and never reduce `unknown_unresolved`.
   * `unknown_unresolved`
   * is the remainder with no recorded failure signal — finished cleanly and
   * awaiting a merge verdict, still in flight, or only transient launch
   * receipts; the ledger simply records no terminal productivity outcome
   * for it. All are counts of
   * recorded evidence over the retained window, so 0 is a real measurement.
   */
  unknown_empty: number;
  unknown_nonzero_exit: number;
  /**
   * Jobs inside the unknown cohort whose recorded finish evidence
   * measured a nonzero diff — the positive side of the same `empty`
   * verdict `unknown_empty` counts: `empty === false` on the standing
   * finish row, or a positive recorded `diff_files`/`diff_lines` where
   * the boolean stayed unrecorded (the fields join independently
   * newest-explicit-wins, so a producer that writes the size without
   * the flag still counts). These jobs produced publishable work, so
   * their missing merge verdict reads as awaiting the publish/merge
   * pipeline's recorded verdict — legitimately pending or lost — not
   * as a run that produced nothing. Diagnostic context only: a
   * produced diff never explains the missing merge verdict, so these
   * jobs stay in `unknown_unresolved` however the tally reads. Reads
   * jobs-ledger rows only, so the count is real whenever the jobs
   * read succeeded.
   */
  unknown_diff: number;
  unknown_failure_classes: { failure_class: string; jobs: number }[];
  unknown_empty_classes: { empty_class: string; jobs: number }[];
  unknown_task_outcomes: { task_outcome: string; jobs: number }[];
  unknown_skipped: number;
  unknown_skip_reasons: { reason: string; jobs: number }[];
  unknown_empty_tags: { tag: string; jobs: number }[];
  /**
   * Top recorded dupcheck-gate decisions inside the unknown cohort, by
   * jobs — the standing skip/warn/launch words the pre-launch
   * duplicate screen recorded for each unresolved job. A skip here is
   * the gate's own decline explanation beside the jobs-ledger
   * skipped_empty receipt; warn marks launched-despite-warning
   * attempts. Diagnostic context only — never reduces
   * unknown_unresolved.
   */
  unknown_dupcheck_actions: { action: string; jobs: number }[];
  /**
   * Top recorded dupcheck outcome tags inside the unknown cohort, by
   * jobs — the gate's post-hoc confirmations (`already_done` today):
   * warned launches that finished empty exactly as the screen
   * suspected. Diagnostic context only.
   */
  unknown_dupcheck_tags: { tag: string; jobs: number }[];
  unknown_deferred: number;
  unknown_defer_reasons: { reason: string; jobs: number }[];
  /**
   * Jobs inside the unknown cohort whose standing verdict is the fleet's
   * recorded terminal no-op — an empty-family outcome phase
   * (`DONE-NOOP`/`EMPTY`/`EMPTY_DONE`/`SKIPPED-EMPTY`/`NOOP`) no later
   * launch-decision receipt superseded, joined as `noop`. dispatchd's
   * already-merged/terminal-target, recut-skip and repair-freshness
   * verdicts and restock's precheck retirements land here: the fleet
   * recorded that the job needed no publishable work, so the missing
   * merge verdict is explained rather than unresolved. The verdict
   * reads jobs-ledger rows only — no side ledger — so the tally is
   * available whenever the jobs read succeeded.
   */
  unknown_noop: number;
  /**
   * Top recorded no-op reasons inside the unknown cohort, by jobs — the
   * newest empty-family row's `reason` label (`already-merged`,
   * `target_pr_merged`/`target_pr_closed`,
   * `target_pr_conflicts_resolved`, `recut-already-merged`, the
   * precheck retirement labels) or `unlabeled` when the verdict row
   * carried no bounded reason. Empty when none recorded.
   */
  unknown_noop_reasons: { reason: string; jobs: number }[];
  /**
   * Top recorded work-market `reason_codes` inside the unknown cohort,
   * by jobs — the market's own routing verdict for each job's newest
   * `route_decision` row (`preferred_lane`/`healthy_capacity` behind a
   * chosen lane, `no_runnable_lane` when no executor could take it,
   * `hysteresis_*` holds, `hard_down`/`residency_elapsed` switches,
   * `global_admission`/`invalid_requirements`). Each job contributes
   * each recorded code once; a `market_reasons` of `[]` or `null`
   * contributes nothing — recorded-empty and missing evidence stay
   * distinct upstream. This is queue-side diagnostic context, not a
   * launch decision: it explains why the market was or was not routing
   * the job, and never reduces `unknown_unresolved` — a job still
   * awaiting a merge verdict stays unresolved however it was routed.
   */
  unknown_market_reasons: { reason: string; jobs: number }[];
  /**
   * Jobs inside the unknown cohort whose newest work-market
   * route_decision recorded a non-empty `rejected_lanes` list — the
   * market's per-lane rejection record joined as `market_rejected`,
   * the per-lane why behind `no_runnable_lane`/`global_admission`
   * verdicts that `unknown_market_reasons` names only in aggregate.
   * Queue-side diagnostic context like `unknown_market_reasons`:
   * it explains which lanes the market turned the job away from and
   * never reduces `unknown_unresolved`.
   */
  unknown_market_rejected: number;
  /**
   * Top recorded market rejection codes inside the unknown cohort, by
   * jobs — each job contributes each code once however many lanes
   * rejected it for it (the same per-job-per-code rule the unfed
   * rejection accounting applies). Null-reasons entries contribute
   * nothing; a `market_rejected` of `[]` or `null` contributes
   * nothing — recorded-empty and missing evidence stay distinct
   * upstream. Diagnostic context only, never a reduction of
   * `unknown_unresolved`.
   */
  unknown_market_rejected_reasons: { reason: string; jobs: number }[];
  /**
   * Top recorded market chosen lanes inside the unknown cohort, by
   * jobs — the newest route_decision's `chosen_lane` (`market_lane`)
   * over the cohort's jobs whose decision named a lane: where the
   * market last decided to send work that never recorded a merge
   * verdict. `unknown_market_lane_agree`/`unknown_market_lane_diverge`
   * split that same chosen-lane cohort by whether the job actually
   * ran on the lane the market picked — the launch record can
   * legitimately diverge from decision-side intent (a hysteresis
   * release, batch move or lane change), so a diverging share reads
   * as off-market arrivals rather than market error, the same
   * agree/diverge rule the per-group `market_lane_*` evidence
   * applies. Queue-side routing-intent context like
   * `unknown_market_reasons`: it names where the market sent the
   * unexplained work and never reduces `unknown_unresolved`. Null
   * when the ledger was not read;
   * empty when read but no unknown-cohort outcome carried a chosen
   * lane.
   */
  unknown_market_lanes: { lane: string; jobs: number }[];
  /**
   * Of the unknown cohort's jobs whose newest route_decision chose a
   * lane, those whose recorded lane equals the market's pick — see
   * `unknown_market_lanes`. Null when the ledger was not read; 0 is a
   * real measurement.
   */
  unknown_market_lane_agree: number;
  /**
   * Of the unknown cohort's jobs whose newest route_decision chose a
   * lane, those whose recorded lane differs from the market's pick —
   * the unexplained residue's off-market arrivals. Null when the
   * ledger was not read; 0 is a real measurement.
   */
  unknown_market_lane_diverge: number;
  /**
   * Top recorded market preferred lanes inside the unknown cohort, by
   * jobs — the newest route_decision's `preferred_lane`
   * (`market_preferred`): the lane hint the market evaluated (an open
   * hint records null inside the decision and contributes nothing).
   * Queue-side routing-intent context like `unknown_market_lanes`;
   * never a reduction of `unknown_unresolved`. Same null/empty rule.
   */
  unknown_market_preferred: { lane: string; jobs: number }[];
  /**
   * Jobs inside the unknown cohort whose newest route_decision
   * recorded an override verdict — `market_override`, the market's
   * own `resource_fit`/`unknown_preference`/`preferred_lane_fallback`
   * reason for picking a lane other than the job's preferred hint:
   * the decision-side sibling of the claim-side `lane_override` the
   * `unknown_lane_overrides` tallies already count. Queue-side
   * diagnostic context like `unknown_market_reasons`; never a
   * reduction of `unknown_unresolved`. Same null rule as
   * `unknown_market_lanes`.
   */
  unknown_market_overrides: number;
  /**
   * Top recorded market override reasons inside the unknown cohort,
   * by jobs — the `market_override` codes over the same
   * `unknown_market_overrides` cohort, most jobs first. Diagnostic
   * context only; never a reduction of `unknown_unresolved`.
   */
  unknown_market_override_reasons: { reason: string; jobs: number }[];
  /**
   * Jobs inside the unknown cohort whose recorded session-handoff
   * advisory is a `rate-limit` verdict — the fleet's once-per-attempt
   * receipt that the job's run hit a provider usage-limit wall and
   * produced no usable work. Like a failure classification it explains
   * the missing merge verdict, so these jobs leave
   * `unknown_unresolved`. A `quota-exhausted` advisory — the pending
   * job's lane measured at zero quota, a verdict the producer writes
   * to the market ledger — is queue-side context tallied in
   * `unknown_handoff_triggers` but never reduces the remainder, the
   * same rule `unknown_market_reasons` follows: the job is still
   * waiting on capacity, not failed.
   */
  unknown_handoffs: number;
  /**
   * Top recorded session-handoff trigger labels inside the unknown
   * cohort, by jobs — `rate-limit` attempt kills (the jobs-ledger
   * verdict) and `quota-exhausted` pending-lane verdicts (accepted
   * producer vocabulary). Diagnostic context only; only the
   * rate-limit share is counted in `unknown_handoffs`.
   */
  unknown_handoff_triggers: { trigger: string; jobs: number }[];
  /**
   * Top recorded session-handoff lane labels inside the unknown
   * cohort, by jobs — the advisory's `lane` in the bounded lane-id
   * shape: the lane whose run died on a `rate-limit` verdict, the
   * zero-quota lane on a `quota-exhausted` one (usually the job's
   * own lane, but the recorded advisory lane, which can differ when
   * the job moved lanes). The unknown cohort's first per-lane
   * breakdown of its wall evidence: which lanes' advisories explain
   * the unexplained jobs. Diagnostic context only; never a reduction
   * of `unknown_unresolved`.
   */
  unknown_handoff_lanes: { lane: string; jobs: number }[];
  /**
   * Top recorded session-handoff target labels inside the unknown
   * cohort, by jobs — the advisory's `target` in the bounded lane-id
   * shape: the market's chosen lane on `quota-exhausted` verdicts
   * (the recorded reroute — where the fleet wanted to send the
   * walled work), which the rate-limit producer never records. A
   * job contributes only when its standing advisory recorded a
   * bounded target. Diagnostic context only; never a reduction of
   * `unknown_unresolved`.
   */
  unknown_handoff_targets: { target: string; jobs: number }[];
  /**
   * Jobs inside the unknown cohort carrying the fleet's recorded
   * provider-wall lane hold — dispatchd's `autobackoff_hold` receipts
   * joined as `provider_wall_*`. A hold only lands on a failed or
   * no-work run (the auth scanner additionally requires its
   * `auth_failures` streak), so like a `rate-limit` handoff it is the
   * fleet's recorded receipt that the attempt died on a provider wall
   * — it explains the missing merge verdict and leaves
   * `unknown_unresolved` for both trigger families. Reads jobs-ledger
   * rows only, so the tally is real whenever the jobs read succeeded.
   */
  unknown_provider_walls: number;
  /**
   * Top recorded provider-wall trigger labels inside the unknown
   * cohort, by jobs — the fold's derived `usage-limit`/`auth-failure`
   * families; jobs whose pattern stayed outside the producer's
   * mirrored tables contribute to `unknown_provider_walls` but no
   * label here. Diagnostic context only.
   */
  unknown_provider_wall_triggers: { trigger: string; jobs: number }[];
  /**
   * Top recorded provider-wall lane labels inside the unknown
   * cohort, by jobs — the held lane each `autobackoff_hold` receipt
   * named in the bounded lane-id shape (`provider_wall_lane`; the
   * held lane is usually the job's own lane but the recorded hold
   * lane, which can differ when the job moved lanes). Diagnostic
   * context only; never a reduction of `unknown_unresolved`.
   */
  unknown_provider_wall_lanes: { lane: string; jobs: number }[];
  /**
   * Top recorded provider-wall pattern ids inside the unknown
   * cohort, by jobs — the receipt's `pattern` signature verbatim in
   * the bounded label shape (`claude_usage_limit`,
   * `devin_weekly_quota`, `codex_auth_failure`, ...): finer than the
   * trigger family, it names which provider wall fired — a
   * `claude_usage_limit` hold and a `devin_weekly_quota` hold are
   * different capacity answers under the same `usage-limit`
   * family. Every recognized hold contributes its pattern —
   * including ids outside the mirrored trigger tables, whose
   * trigger stays null but whose bounded pattern still tallies.
   * Diagnostic context only; never a reduction of
   * `unknown_unresolved`.
   */
  unknown_provider_wall_patterns: { pattern: string; jobs: number }[];
  /**
   * Jobs inside the unknown cohort carrying the fleet's recorded
   * slot-throttle detection — dispatchd's `pool` receipts joined as
   * `pool_kind`. The receipt is scan-time evidence, not a terminal
   * verdict: the detector fires on a log-tail pattern match for any
   * job whose `.base` still stands, so a recovered run, an in-flight
   * run and a finished run all carry it — it never reduces
   * `unknown_unresolved`, the same rule `unknown_market_reasons`
   * follows: the job's terminal state stays genuinely unrecorded.
   * Reads jobs-ledger rows only, so the tally is real whenever the
   * jobs read succeeded.
   */
  unknown_pool_throttles: number;
  /**
   * Top recorded pool throttle classes inside the unknown cohort, by
   * jobs — the producer's closed CLS vocabulary (`credits_exhausted`,
   * `usage_limit`, `model_capacity`, `rate_limit`). Diagnostic
   * context only; never a reduction of `unknown_unresolved`.
   */
  unknown_pool_kinds: { kind: string; jobs: number }[];
  /**
   * Jobs inside the unknown cohort carrying recorded merge-queue
   * evidence — the merge-events.jsonl observations joined as
   * `merge_queue` for the job's standing PR, so a job still awaiting
   * its merge verdict reads with the queue-side history the fleet
   * recorded for its PR. `unknown_merge_queue_blocked` counts those
   * whose recorded merge queue blocked the PR at least once, and
   * `unknown_merge_queue_blocked_reasons` tallies the distinct
   * recorded blocker codes — each job contributes each reason once —
   * most jobs first. `unknown_merge_queue_check_failures`,
   * `unknown_merge_queue_conflicts`, `unknown_merge_queue_retries`
   * and `unknown_merge_queue_recuts` count the same cohort's jobs
   * whose PR recorded at least one failed check observation, merge
   * conflict, merge-retry request or recut request. Queue-side
   * diagnostic context like `unknown_market_reasons`: it explains
   * what the merge queue was doing with the PR and never reduces
   * `unknown_unresolved` — a job still awaiting a merge verdict
   * stays unresolved however the queue treated it.
   */
  unknown_merge_queue: number;
  unknown_merge_queue_blocked: number;
  unknown_merge_queue_blocked_reasons: { reason: string; jobs: number }[];
  unknown_merge_queue_check_failures: number;
  /** Of unknown_merge_queue, jobs whose PR recorded a merge-blocking (`required: true`) check failure. */
  unknown_merge_queue_required_check_failures: number;
  /** Of unknown_merge_queue, jobs whose PR recorded the `checks_passed` boundary verdict. */
  unknown_merge_queue_checks_passed: number;
  unknown_merge_queue_conflicts: number;
  unknown_merge_queue_retries: number;
  unknown_merge_queue_recuts: number;
  /**
   * Jobs inside the unknown cohort whose standing pull request was a
   * recorded red-master culprit — the merge pipeline's
   * red-default-branch incident journal joined as `red_master`: the
   * incident is itself proof the merge landed and broke main, so it
   * reads beside the merge-queue history as queue-side diagnostic
   * context. It never feeds `unknown_unresolved` — the merge verdict
   * still belongs to the jobs and reward ledgers. Reads the
   * red-master side ledger, so the tally is real only when that tail
   * was read.
   */
  unknown_red_masters: number;
  /**
   * Jobs inside the unknown cohort carrying the node runner's recorded
   * execution verdict — `phm-node-runner.v1` finish rows joined as
   * `node_outcome`: the offloaded node-pack job's terminal verdict
   * (`succeeded`/`fenced`/`failed`). Node-pack jobs produce result
   * artifacts, not pull requests, so the verdict is the job's own
   * answer to "did the work run" — like a failure classification it
   * explains the missing merge verdict, so these jobs leave
   * `unknown_unresolved` for all three verdict words: a `failed` or
   * `fenced` attempt is the recorded failure signal, and a
   * `succeeded` attempt is the recorded terminal success the node
   * path was built to produce. `unknown_node_verdicts` tallies the
   * recorded verdict words, most jobs first. Reads jobs-ledger rows
   * only, so the tallies are real whenever the jobs read succeeded.
   */
  unknown_node_outcomes: number;
  unknown_node_verdicts: { verdict: string; jobs: number }[];
  /**
   * Jobs inside the unknown cohort carrying the session pool's
   * recorded execution verdict — `fleet.session-pool.v1` finish rows
   * joined as `session_pool_outcome`: the session-pooled node-queue
   * job's verdict in the producer's closed two-word vocabulary
   * (`completed` the attempt's run returned a result reference the
   * queue accepted, `lease-expiry` the pool stopped or failed with
   * the task still in flight so its claim expires and the work
   * becomes routable again uncompleted). Pooled tasks produce queue
   * result references, not pull requests, so `merged` stays null
   * however the attempt ended. `unknown_session_pool_completed`
   * counts the subset whose standing verdict is `completed` — the
   * pool's recorded terminal success, the same kind of "work done
   * through the offloaded path" answer a node `succeeded` gives, so
   * it explains the missing merge verdict and leaves
   * `unknown_unresolved`. A `lease-expiry` verdict is transient by
   * the producer's own contract — the work becomes routable again
   * and its next attempt's outcome is still unrecorded — so those
   * jobs stay in `unknown_unresolved` however the verdict tallies,
   * the same rule a `retry` launch_failed receipt follows.
   * `unknown_session_pool_verdicts` tallies the recorded verdict
   * words, most jobs first. Reads jobs-ledger rows only, so the
   * tallies are real whenever the jobs read succeeded.
   */
  unknown_session_pool_outcomes: number;
  unknown_session_pool_verdicts: { verdict: string; jobs: number }[];
  unknown_session_pool_completed: number;
  /**
   * Jobs inside the unknown cohort carrying the standing PR's newest
   * recorded cross-model review verdict — `cross_review` joined from
   * <ashlr>/fleet/cross-review.jsonl through the job's unambiguous
   * canonical PR claim. Review-gate context like the merge-queue join:
   * a `reject` is the recorded reason the PR may never merge, so it
   * explains the missing merge verdict without ever reducing
   * `unknown_unresolved` (a review verdict is not a merge verdict).
   * `unknown_cross_review_verdicts` tallies the recorded verdict words
   * (`approve`/`reject`/`failed`/`skipped`), most jobs first. Reads the
   * cross-review side ledger, so the tallies are real only when that
   * tail was read.
   */
  unknown_cross_reviews: number;
  unknown_cross_review_verdicts: { verdict: string; jobs: number }[];
  /**
   * Jobs inside the unknown cohort carrying the standing PR's newest
   * recorded Devin review-gate observation — `review_load` joined from
   * <ashlr>/devin/review-signals.jsonl through the job's unambiguous
   * canonical PR claim, the same join `cross_review` uses. Review-load
   * context like the cross-review join: a `triggered` observation means
   * the gate fired on the PR's recorded head and its `findings` count
   * the devin-bot items the head attracted — evidence the PR is live
   * and under recorded automated review while the merge verdict stays
   * unrecorded — while `refused` records the gate declining (no
   * findings by contract). Queue-side diagnostic like the merge-queue
   * join: it never feeds `unknown_unresolved` — a review observation
   * is not a merge verdict, so the job stays unresolved however the
   * gate ruled. `unknown_review_load_states` tallies the recorded gate
   * states (`triggered`/`refused`), most jobs first, and
   * `unknown_review_load_findings_sum`/`unknown_review_load_findings_known`
   * carry the findings-count sum and its coverage denominator for the
   * mean the report renders — a `null` findings count (the fetch
   * failed) is unknown, never a zero. Reads the review-signal side
   * ledger, so the tallies are real only when that tail was read.
   */
  unknown_review_loads: number;
  unknown_review_load_states: { state: string; jobs: number }[];
  unknown_review_load_findings_sum: number;
  unknown_review_load_findings_known: number;
  /**
   * Jobs inside the unknown cohort whose standing publish-station
   * verdict is a recorded non-PR disposition — `publish_class` joined
   * from the publish/published rows as `empty`/`archived`/`denied`/
   * `abort_*`. The publish gate rendered a verdict that produced no
   * pull request, so the missing merge verdict is explained the same
   * way a failure classification is and these jobs leave
   * `unknown_unresolved`. A `pr` verdict means a PR opened and the
   * merge verdict is legitimately pending; `unknown` and unrecognized
   * labels carry no recorded disposition and stay unresolved.
   * `unknown_publish_classes` tallies every recorded publish_class
   * word in the cohort — the explaining dispositions beside the
   * awaiting-merge `pr` cells and the unclassifiable `unknown` cells —
   * most jobs first. Reads jobs-ledger rows only, so the tallies are
   * real whenever the jobs read succeeded.
   */
  unknown_publish_verdicts: number;
  unknown_publish_classes: { publish_class: string; jobs: number }[];
  /**
   * Jobs inside the unknown cohort carrying the fleet's recorded
   * classified launch-death receipt — see the family comment above.
   * Reads jobs-ledger rows only, so the tally is real whenever the
   * jobs read succeeded. Diagnostic context only: a `retry` receipt
   * is transient backoff whose next attempt is still unrecorded and
   * a `give_up` receipt explains only through the failure_class its
   * reason already feeds, so neither reduces `unknown_unresolved`.
   */
  unknown_launch_failures: number;
  /**
   * Top recorded launch_failed `reason` labels inside the unknown
   * cohort, by jobs — dispatchd's launch_precheck vocabulary
   * (`launch_timeout`, `launch_interrupted`,
   * `local_backend_unavailable`, `authentication`,
   * `resource_exhausted`, `provider_unavailable`,
   * `launch_script_error`) plus whatever bounded label a producer
   * wrote. Diagnostic context only; never a reduction of
   * `unknown_unresolved`.
   */
  unknown_launch_fail_reasons: { reason: string; jobs: number }[];
  /**
   * Top recorded launch_failed `class` words inside the unknown
   * cohort, by jobs — the receipt's retryability verdict
   * (`retryable`/`permanent`) over the jobs whose receipt recorded
   * one; a receipt whose class field was missing or outside the
   * closed vocabulary contributes to `unknown_launch_failures` and
   * the reason tally but no cell here. Diagnostic context only;
   * never a reduction of `unknown_unresolved`.
   */
  unknown_launch_fail_classes: { class: string; jobs: number }[];
  /**
   * Top recorded launch_failed `action` words inside the unknown
   * cohort, by jobs — `retry` (the line went back to ready.tsv under
   * backoff; the job's next attempt is still unrecorded) beside
   * `give_up` (the bounded budget was spent or the failure
   * permanent; the give_up reason already explains through
   * `unknown_failure_classes`). Diagnostic context only; never a
   * reduction of `unknown_unresolved`.
   */
  unknown_launch_fail_actions: { action: string; jobs: number }[];
  /**
   * Jobs inside the unknown cohort whose standing dispatch claim
   * recorded a lane override (`lane_override` joined from the newest
   * `claim`/`batch_claim` row — the recorded reason the launch left
   * its hinted lane: the market's `resource_fit`/
   * `unknown_preference`/`preferred_lane_fallback` codes or the
   * literal `batch_session`). Claim-time routing evidence like the
   * market verdicts: it names how the unexplained jobs were routed,
   * never whether their merge verdict exists, so it never reduces
   * `unknown_unresolved`.
   */
  unknown_lane_overrides: number;
  /**
   * Top recorded lane-override reason words inside the unknown
   * cohort, by jobs — the `lane_override` codes over the same
   * `unknown_lane_overrides` cohort, most jobs first. Diagnostic
   * context only; never a reduction of `unknown_unresolved`.
   */
  unknown_lane_override_reasons: { reason: string; jobs: number }[];
  /**
   * Of `unknown_lane_overrides`, jobs whose standing claim also
   * recorded a non-empty lane-hint blocking-code list
   * (`lane_hint_blocked_by` — the rejected preferred lane's
   * `reason_codes` the claim spread from the market's
   * route_decision). A recorded empty list (`[]` — the market's
   * "nothing blocked it" verdict: unknown preference or merely
   * outranked) and `batch_claim` rows, which never carry the field,
   * count in `unknown_lane_overrides` but not here. Diagnostic
   * context only; never a reduction of `unknown_unresolved`.
   */
  unknown_lane_blocked: number;
  /**
   * Top recorded lane-hint blocking codes inside the unknown
   * cohort, by jobs — each job contributes each distinct code its
   * standing claim's list carries once however the list overlaps
   * (the same rule `unknown_market_rejected_reasons` keeps), most
   * jobs first. Diagnostic context only; never a reduction of
   * `unknown_unresolved`.
   */
  unknown_lane_blocked_reasons: { reason: string; jobs: number }[];
  /**
   * Jobs inside the unknown cohort whose retained window still
   * carries the dispatch claim receipt — `claimed === true` on the
   * outcome fold's claim/batch_claim join (see the per-group
   * `claimed_known` evidence). It splits the unexplained remainder
   * into work the fleet provably dispatched whose terminal outcome
   * stayed unrecorded versus jobs no claim row survived for — a
   * coverage-floor distinction, never a reduction of
   * `unknown_unresolved`. Reads jobs-ledger rows only, so the tally
   * is real whenever the jobs read succeeded; 0 is a real
   * measurement.
   */
  unknown_claimed: number;
  /**
   * Of `unknown_deferred`, jobs whose standing keep-queued verdict
   * cited a covering attempt — `defer_repeat_of` non-null and naming
   * a job other than the outcome's own (`active-attempt` self-defers
   * are the job's own in-flight attempt, excluded the same way
   * foldCoverOutcomes' `self_links` rule excludes them from cover
   * verdicts). The cite is the dedupe machinery's recorded answer to
   * "why was this job kept queued" — another attempt already covers
   * the work — so the unexplained share resting on real covers reads
   * differently than defers citing nothing. Diagnostic context only;
   * never a reduction of `unknown_unresolved`. Reads jobs-ledger
   * rows only; 0 is a real measurement.
   */
  unknown_defer_covered: number;
  /**
   * Of `unknown_noop`, jobs whose standing terminal no-op verdict
   * cited a covering attempt — `noop_repeat_of` non-null and naming
   * a job other than the outcome's own, the same non-self rule
   * `unknown_defer_covered` keeps. The cite is the recut/admission
   * machinery's recorded cover — the prior attempt the no-op
   * resolved against — so the explained share resting on recorded
   * covers reads differently than verdicts citing nothing.
   * Diagnostic context only; never a reduction of
   * `unknown_unresolved`. Reads jobs-ledger rows only; 0 is a real
   * measurement.
   */
  unknown_noop_covered: number;
  /**
   * Jobs inside the unknown cohort whose standing publish verdict
   * was a reaper-inferred empty — `publish_inferred === true`, the
   * `inferred: true` tag reap-one.sh puts on RESULT EMPTY lines it
   * inferred through the 12.1 heuristic rather than measuring (see
   * the per-group `publish_inferred` evidence). It splits the
   * unknown cohort's recorded publish verdicts into inferred —
   * weaker — and measured evidence. Diagnostic context only; never
   * a reduction of `unknown_unresolved`. Reads jobs-ledger rows
   * only; 0 is a real measurement.
   */
  unknown_publish_inferred: number;
  unknown_unresolved: number;
  /**
   * Top recorded `usage_missing` labels across every folded outcome —
   * known, unknown and unclassified alike, since usage capture is not
   * merge evidence. Each entry is a finish row's own capture-gap reason
   * (dispatchd's devin-, claude- and tokens-line- vocabulary or whatever
   * bounded label a producer wrote), so an operator sees where usage
   * telemetry is actually broken rather than only that tokens coverage
   * is thin. Empty when no outcome recorded one; counts cover the
   * retained window.
   */
  usage_missing: { usage_missing: string; jobs: number }[];
  /**
   * Top recorded `usage_source` labels across every folded outcome —
   * which measurement path actually supplied the usage figures
   * (devin-sessions-db, claude-result-json, tokens-line, ...). Paired
   * with usage_missing it separates "no usage reported" from "usage
   * reported through the fallback path". Same scope and bounds as
   * usage_missing.
   */
  usage_sources: { usage_source: string; jobs: number }[];
  /**
   * Top recorded `repo` labels across every folded outcome — known,
   * unknown and unclassified alike, since repo identity is not merge
   * evidence (the same scope rule usage_missing/usage_sources follow).
   * Each entry is the repo the job targeted in the outcome fold's
   * bounded repo-label shape, so an operator sees which repos the
   * retained window's outcomes came from. Empty when no outcome
   * recorded one; counts cover the retained window.
   */
  repos: { repo: string; jobs: number }[];
}

/** Running tallies for the outcome-quality signals; every count starts at zero and means stay sums until emitted. */
interface WeightEvidenceTally {
  ciPass: number; ciKnown: number;
  crossApprove: number; crossReject: number; crossFailed: number; crossSkipped: number; crossReviewKnown: number;
  reviewLoadTriggered: number; reviewLoadRefused: number; reviewLoadKnown: number;
  reviewLoadFindingsSum: number; reviewLoadFindingsKnown: number;
  costSum: number; costKnown: number;
  wallSum: number; wallKnown: number;
  ttmSum: number; ttmKnown: number;
  queueWaitSum: number; queueWaitKnown: number;
  ciWallSum: number; ciWallKnown: number;
  publishWaitSum: number; publishWaitKnown: number;
  laneBlocked: number; blockedReasons: Map<string, number>;
  tokensSum: number; tokensKnown: number;
  tokenMixKnown: number;
  tokenFreshSum: number; tokenReadSum: number; tokenWriteSum: number; tokenOutSum: number;
  passkSum: number; passkKnown: number;
  acusSum: number; acusKnown: number;
  poolPctSum: number; poolPctKnown: number;
  modeledCostSum: number; modeledCostKnown: number;
  launchCost: number; launchCostMeasured: number;
  launchPeakSum: number; launchPeakKnown: number;
  launchCpuSum: number; launchCpuKnown: number;
  launchCpuPeakSum: number; launchCpuPeakKnown: number;
  launchMemFreeSum: number; launchMemFreeKnown: number;
  launchSwapSum: number; launchSwapKnown: number;
  launchPressured: number;
  launchFailures: number;
  launchFailReasons: Map<string, number>;
  launchFailClasses: Map<string, number>;
  launchFailActions: Map<string, number>;
  launchFailAttemptSum: number; launchFailAttemptKnown: number;
  diffFilesSum: number; diffFilesKnown: number;
  diffLinesSum: number; diffLinesKnown: number;
  usageMissingKnown: number;
  laneOverrides: number;
  overrideReasons: Map<string, number>;
  marketRejected: number;
  rejectedReasons: Map<string, number>;
  marketDecisions: number;
  marketLaneKnown: number;
  marketLaneAgree: number;
  marketLaneDiverge: number;
  marketLaneNone: number;
  marketLaneLabels: Map<string, number>;
  marketPreferredKnown: number;
  marketPreferredLabels: Map<string, number>;
  marketOverridesKnown: number;
  marketOverrideReasons: Map<string, number>;
  marketReasonsKnown: number;
  marketReasonLabels: Map<string, number>;
  handoff: number;
  handoffTriggers: Map<string, number>;
  providerWall: number;
  providerWallTriggers: Map<string, number>;
  pool: number;
  poolKinds: Map<string, number>;
  poolMemFreeSum: number; poolMemFreeKnown: number;
  poolSwapSum: number; poolSwapKnown: number;
  poolPressured: number;
  dupcheck: number;
  dupcheckActions: Map<string, number>;
  dupcheckTags: Map<string, number>;
  redMaster: number;
  redMasterUnresolved: number;
  redMasterFixSum: number; redMasterFixKnown: number;
  mergeQueue: number;
  mergeQueueBlocked: number;
  mergeQueueBlockedReasons: Map<string, number>;
  mergeQueueCheckFailures: number;
  mergeQueueRequiredCheckFailures: number;
  mergeQueueChecksPassed: number;
  mergeQueueConflicts: number;
  mergeQueueRetries: number;
  mergeQueueRecuts: number;
  repos: number;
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
  marketViewKnown: number;
  marketViewUtilKnown: number; marketViewUtilSum: number;
  marketViewEmptyKnown: number; marketViewEmptySum: number;
  marketViewYieldKnown: number; marketViewYieldSum: number;
  marketViewLatencyKnown: number; marketViewLatencySum: number;
  marketViewPostures: Map<string, number>;
  marketViewCostClasses: Map<string, number>;
  experimentArmsKnown: number;
  experimentArmCells: Map<string, ExperimentArmCell>;
  claimed: number;
  taskHashes: Map<string, number>;
  promptHashes: Map<string, number>;
  rebaseHashes: Map<string, number>;
  baseShaKnown: number;
  publishInferred: number;
}

const freshTally = (): WeightEvidenceTally => ({
  ciPass: 0, ciKnown: 0,
  crossApprove: 0, crossReject: 0, crossFailed: 0, crossSkipped: 0, crossReviewKnown: 0,
  reviewLoadTriggered: 0, reviewLoadRefused: 0, reviewLoadKnown: 0,
  reviewLoadFindingsSum: 0, reviewLoadFindingsKnown: 0,
  costSum: 0, costKnown: 0, wallSum: 0, wallKnown: 0, ttmSum: 0, ttmKnown: 0,
  queueWaitSum: 0, queueWaitKnown: 0, ciWallSum: 0, ciWallKnown: 0,
  publishWaitSum: 0, publishWaitKnown: 0,
  laneBlocked: 0, blockedReasons: new Map(),
  tokensSum: 0, tokensKnown: 0,
  tokenMixKnown: 0, tokenFreshSum: 0, tokenReadSum: 0, tokenWriteSum: 0, tokenOutSum: 0,
  passkSum: 0, passkKnown: 0,
  acusSum: 0, acusKnown: 0, poolPctSum: 0, poolPctKnown: 0,
  modeledCostSum: 0, modeledCostKnown: 0,
  launchCost: 0, launchCostMeasured: 0,
  launchPeakSum: 0, launchPeakKnown: 0, launchCpuSum: 0, launchCpuKnown: 0,
  launchCpuPeakSum: 0, launchCpuPeakKnown: 0,
  launchMemFreeSum: 0, launchMemFreeKnown: 0,
  launchSwapSum: 0, launchSwapKnown: 0, launchPressured: 0,
  launchFailures: 0, launchFailReasons: new Map(), launchFailClasses: new Map(),
  launchFailActions: new Map(), launchFailAttemptSum: 0, launchFailAttemptKnown: 0,
  diffFilesSum: 0, diffFilesKnown: 0, diffLinesSum: 0, diffLinesKnown: 0, usageMissingKnown: 0,
  laneOverrides: 0, overrideReasons: new Map(),
  marketRejected: 0, rejectedReasons: new Map(),
  marketDecisions: 0, marketLaneKnown: 0, marketLaneAgree: 0,
  marketLaneDiverge: 0, marketLaneNone: 0, marketLaneLabels: new Map(),
  marketPreferredKnown: 0, marketPreferredLabels: new Map(),
  marketOverridesKnown: 0, marketOverrideReasons: new Map(),
  marketReasonsKnown: 0, marketReasonLabels: new Map(),
  handoff: 0, handoffTriggers: new Map(),
  providerWall: 0, providerWallTriggers: new Map(),
  pool: 0, poolKinds: new Map(),
  poolMemFreeSum: 0, poolMemFreeKnown: 0,
  poolSwapSum: 0, poolSwapKnown: 0, poolPressured: 0,
  dupcheck: 0, dupcheckActions: new Map(), dupcheckTags: new Map(),
  redMaster: 0, redMasterUnresolved: 0, redMasterFixSum: 0, redMasterFixKnown: 0,
  mergeQueue: 0, mergeQueueBlocked: 0, mergeQueueBlockedReasons: new Map(),
  mergeQueueCheckFailures: 0, mergeQueueRequiredCheckFailures: 0, mergeQueueChecksPassed: 0,
  mergeQueueConflicts: 0, mergeQueueRetries: 0,
  mergeQueueRecuts: 0, repos: 0, repoLabels: new Map(),
  nodeOutcomes: 0, nodeVerdicts: new Map(),
  sessionPoolOutcomes: 0, sessionPoolVerdicts: new Map(),
  recoveryChildren: 0, recoveryReasons: new Map(), spawnedRecoveries: 0,
  modelsKnown: 0, modelLabels: new Map(), tiersKnown: 0, tierLabels: new Map(),
  sublanesKnown: 0, sublaneLabels: new Map(),
  batchMembers: 0, batchSizeKnown: 0, batchSizeSum: 0,
  areasKnown: 0, areaLabels: new Map(),
  marketViewKnown: 0,
  marketViewUtilKnown: 0, marketViewUtilSum: 0,
  marketViewEmptyKnown: 0, marketViewEmptySum: 0,
  marketViewYieldKnown: 0, marketViewYieldSum: 0,
  marketViewLatencyKnown: 0, marketViewLatencySum: 0,
  marketViewPostures: new Map(), marketViewCostClasses: new Map(),
  experimentArmsKnown: 0, experimentArmCells: new Map(),
  claimed: 0,
  taskHashes: new Map(), promptHashes: new Map(), rebaseHashes: new Map(),
  baseShaKnown: 0, publishInferred: 0,
});

/** Top recorded lane-hint blocking codes kept per group, most jobs first. */
const MAX_BLOCKED_REASONS = 8;
/** Top recorded market rejection codes kept per group, most jobs first. */
const MAX_REJECTED_REASONS = 8;
/** Top recorded market chosen lanes kept per group, most jobs first. */
const MAX_MARKET_LANES = 8;
/** Top recorded market preferred lanes kept per group, most jobs first. */
const MAX_MARKET_PREFERRED = 8;
/** Top recorded market reason codes kept per group, most jobs first. */
const MAX_MARKET_REASONS = 8;
/** Top recorded merge-queue blocker codes kept per group, most jobs first. */
const MAX_MERGE_QUEUE_REASONS = 8;

/**
 * The batch-member task_outcome words that end the attempt without a
 * publish — dispatchd's batcher.RETRY set. `done`/`skipped` members hand
 * off to their own per-job publish and stay awaiting-verdict unresolved;
 * the requeue words are the member's recorded failure signal.
 */
const TASK_OUTCOME_RETRY: ReadonlySet<string> = new Set(['failed', 'deferred', 'unreported']);

/**
 * The publish-station class words that end the job without a pull
 * request — reap-one.sh's non-PR RESULT dispositions (`empty`,
 * `archived`, `denied`) plus the `abort_<word>` gate refusals
 * (`abort_secret_shape` and kin). `pr` means a PR opened and the
 * merge verdict is legitimately pending; `unknown` and any other
 * bounded label carry no recorded disposition, so they stay
 * unresolved — the same fail-toward-unexplained rule the rest of the
 * cohort applies.
 */
const PUBLISH_VERDICT_EXPLAINS: ReadonlySet<string> = new Set(['empty', 'archived', 'denied']);
const publishVerdictExplains = (publishClass: string): boolean =>
  PUBLISH_VERDICT_EXPLAINS.has(publishClass) || publishClass.startsWith('abort_');

const MAX_OVERRIDE_REASONS = 8;
/** Top recorded handoff trigger labels kept per group and in the unknown cohort, most jobs first. */
const MAX_HANDOFF_TRIGGERS = 8;
/** Top recorded session-handoff lane labels kept in the unknown cohort, most jobs first. */
const MAX_HANDOFF_LANES = 8;
/** Top recorded session-handoff reroute targets kept in the unknown cohort, most jobs first. */
const MAX_HANDOFF_TARGETS = 8;
/** Top recorded provider-wall trigger labels kept per group and in the unknown cohort, most jobs first. */
const MAX_PROVIDER_WALL_TRIGGERS = 8;
/** Top recorded provider-wall held lanes kept in the unknown cohort, most jobs first. */
const MAX_PROVIDER_WALL_LANES = 8;
/** Top recorded provider-wall pattern ids kept in the unknown cohort, most jobs first. */
const MAX_PROVIDER_WALL_PATTERNS = 8;
/** Top recorded pool throttle classes kept per group and in the unknown cohort, most jobs first. */
const MAX_POOL_KINDS = 8;
/** Top dupcheck decision/tag labels kept per evidence group. */
const MAX_DUPCHECK_LABELS = 8;
/** Top recorded repo labels kept per group and at set level, most jobs first. */
const MAX_REPOS = 8;
/** Top recorded node-runner verdict words kept per group and in the unknown cohort, most jobs first. */
const MAX_NODE_VERDICTS = 8;
/** Top recorded session-pool verdict words kept per group and in the unknown cohort, most jobs first. */
const MAX_SESSION_POOL_VERDICTS = 8;
/** Top recorded claude-recovery spawn reasons kept per group, most jobs first. */
const MAX_RECOVERY_REASONS = 8;
/** Top recorded cross-review verdict words kept in the unknown cohort, most jobs first. */
const MAX_CROSS_REVIEW_VERDICTS = 8;
/** Top recorded review-gate states kept in the unknown cohort, most jobs first. */
const MAX_REVIEW_LOAD_STATES = 8;
/** Top recorded publish_class words kept in the unknown cohort, most jobs first. */
const MAX_PUBLISH_CLASSES = 8;
/** Top recorded launch_failed `reason` labels kept per group, most jobs first. */
const MAX_LAUNCH_FAIL_REASONS = 8;
/** Top recorded launch_failed `class` words kept per group, most jobs first. */
const MAX_LAUNCH_FAIL_CLASSES = 8;
/** Top recorded launch_failed `action` words kept per group, most jobs first. */
const MAX_LAUNCH_FAIL_ACTIONS = 8;
/** Top recorded market chosen/preferred lane labels kept in the unknown cohort, most jobs first. */
const MAX_UNKNOWN_MARKET_LANES = 8;
/** Top recorded executor model labels kept per group, most jobs first. */
const MAX_MODELS = 8;
/** Top recorded queue tier labels kept per group, most jobs first. */
const MAX_TIERS = 8;
/** Top recorded sublane labels kept per group, most jobs first. */
const MAX_SUBLANES = 8;
/** Top recorded batch source-area labels kept per group, most jobs first. */
const MAX_AREAS = 8;
/** Top recorded market-view posture/cost_class labels kept per group, most jobs first. */
const MAX_MARKET_VIEW_LABELS = 8;
/** Top recorded (ab, arm) experiment cells kept per group, most jobs first. */
const MAX_EXPERIMENT_ARMS = 8;

/** One recorded experiment-label cell: the (ab, arm) pair with its job count; a missing half stays null. */
interface ExperimentArmCell { ab: string | null; arm: string | null; jobs: number }

/**
 * Deterministic (ab, arm) cell order — jobs descending, then ab, then
 * arm, the same ordering foldExperimentArms applies (a missing half
 * sorts as the empty string). The result is capped at
 * MAX_EXPERIMENT_ARMS with the largest cells kept.
 */
const rankExperimentArmCells = (cells: ReadonlyMap<string, ExperimentArmCell>): ExperimentArmCell[] =>
  [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || (a.ab ?? '').localeCompare(b.ab ?? '') || (a.arm ?? '').localeCompare(b.arm ?? ''))
    .slice(0, MAX_EXPERIMENT_ARMS)
    .map(({ ab, arm, jobs }) => ({ ab, arm, jobs }));
/**
 * Longest recorded executor label (model/tier) kept per group — the
 * same 128-char bound the route-id scalars keep. The outcome fold
 * joins model/tier as free trimmed strings, so a longer recorded
 * value is skipped here, never truncated into a misleading cell.
 */
const MAX_EXECUTOR_LABEL_CHARS = 128;

/**
 * Coverage and repeat figures over one recorded-identity digest map —
 * `known` is every member carrying the digest (the map's total), and
 * `repeatJobs` the members whose digest at least one other member
 * also recorded, the same "identity carried by more than one outcome"
 * repeat foldAttemptIdentityOutcomes tallies fleet-wide, scoped to
 * the group.
 */
const identityCoverage = (counts: ReadonlyMap<string, number>): { known: number; repeatJobs: number } => {
  let known = 0;
  let repeatJobs = 0;
  for (const c of counts.values()) {
    known += c;
    if (c >= 2) repeatJobs += c;
  }
  return { known, repeatJobs };
};

const evidenceOf = (t: WeightEvidenceTally): RouterWeightEvidence => {
  const taskIdentity = identityCoverage(t.taskHashes);
  const promptIdentity = identityCoverage(t.promptHashes);
  const rebaseIdentity = identityCoverage(t.rebaseHashes);
  return {
  ci_first_pass_known: t.ciKnown,
  ci_first_pass_rate: t.ciKnown === 0 ? null : round6(t.ciPass / t.ciKnown),
  cross_review_known: t.crossReviewKnown,
  cross_review: t.crossReviewKnown === 0 ? null
    : { approve: t.crossApprove, reject: t.crossReject, failed: t.crossFailed, skipped: t.crossSkipped },
  review_load_known: t.reviewLoadKnown,
  review_load: t.reviewLoadKnown === 0 ? null
    : { triggered: t.reviewLoadTriggered, refused: t.reviewLoadRefused,
        findings_mean: t.reviewLoadFindingsKnown === 0 ? null : round6(t.reviewLoadFindingsSum / t.reviewLoadFindingsKnown) },
  cost_known: t.costKnown,
  cost_usd_mean: t.costKnown === 0 ? null : round6(t.costSum / t.costKnown),
  wall_known: t.wallKnown,
  wall_s_mean: t.wallKnown === 0 ? null : round6(t.wallSum / t.wallKnown),
  ttm_known: t.ttmKnown,
  ttm_s_mean: t.ttmKnown === 0 ? null : round6(t.ttmSum / t.ttmKnown),
  queue_wait_known: t.queueWaitKnown,
  queue_wait_s_mean: t.queueWaitKnown === 0 ? null : round6(t.queueWaitSum / t.queueWaitKnown),
  ci_wall_known: t.ciWallKnown,
  ci_wall_s_mean: t.ciWallKnown === 0 ? null : round6(t.ciWallSum / t.ciWallKnown),
  publish_wait_known: t.publishWaitKnown,
  publish_wait_s_mean: t.publishWaitKnown === 0 ? null : round6(t.publishWaitSum / t.publishWaitKnown),
  lane_blocked_known: t.laneBlocked,
  lane_blocked_reasons: t.laneBlocked === 0 ? null : topJobs(t.blockedReasons, 'reason', MAX_BLOCKED_REASONS),
  tokens_known: t.tokensKnown,
  tokens_total_mean: t.tokensKnown === 0 ? null : round6(t.tokensSum / t.tokensKnown),
  token_mix_known: t.tokenMixKnown,
  token_fresh_input_share_mean: t.tokenMixKnown === 0 ? null : round6(t.tokenFreshSum / t.tokenMixKnown),
  token_cache_read_share_mean: t.tokenMixKnown === 0 ? null : round6(t.tokenReadSum / t.tokenMixKnown),
  token_cache_write_share_mean: t.tokenMixKnown === 0 ? null : round6(t.tokenWriteSum / t.tokenMixKnown),
  token_output_share_mean: t.tokenMixKnown === 0 ? null : round6(t.tokenOutSum / t.tokenMixKnown),
  passk_known: t.passkKnown,
  passk_mean: t.passkKnown === 0 ? null : round6(t.passkSum / t.passkKnown),
  acus_known: t.acusKnown,
  acus_mean: t.acusKnown === 0 ? null : round6(t.acusSum / t.acusKnown),
  pool_pct_used_known: t.poolPctKnown,
  pool_pct_used_mean: t.poolPctKnown === 0 ? null : round6(t.poolPctSum / t.poolPctKnown),
  modeled_cost_known: t.modeledCostKnown,
  modeled_cost_usd_mean: t.modeledCostKnown === 0 ? null : round6(t.modeledCostSum / t.modeledCostKnown),
  launch_cost_known: t.launchCost,
  launch_cost_measured: t.launchCostMeasured,
  launch_peak_processes_mean: t.launchPeakKnown === 0 ? null : round6(t.launchPeakSum / t.launchPeakKnown),
  launch_cpu_pct_mean: t.launchCpuKnown === 0 ? null : round6(t.launchCpuSum / t.launchCpuKnown),
  launch_cpu_pct_peak_mean: t.launchCpuPeakKnown === 0 ? null : round6(t.launchCpuPeakSum / t.launchCpuPeakKnown),
  launch_mem_free_known: t.launchMemFreeKnown,
  launch_mem_free_pct_mean: t.launchMemFreeKnown === 0 ? null : round6(t.launchMemFreeSum / t.launchMemFreeKnown),
  launch_swap_known: t.launchSwapKnown,
  launch_swap_gb_mean: t.launchSwapKnown === 0 ? null : round6(t.launchSwapSum / t.launchSwapKnown),
  launch_pressured: t.launchPressured,
  launch_failures_known: t.launchFailures,
  launch_fail_reasons: t.launchFailures === 0 ? null : topJobs(t.launchFailReasons, 'reason', MAX_LAUNCH_FAIL_REASONS),
  launch_fail_classes: t.launchFailures === 0 ? null : topJobs(t.launchFailClasses, 'class', MAX_LAUNCH_FAIL_CLASSES),
  launch_fail_actions: t.launchFailures === 0 ? null : topJobs(t.launchFailActions, 'action', MAX_LAUNCH_FAIL_ACTIONS),
  launch_fail_attempt_known: t.launchFailAttemptKnown,
  launch_fail_attempt_mean: t.launchFailAttemptKnown === 0 ? null : round6(t.launchFailAttemptSum / t.launchFailAttemptKnown),
  diff_files_known: t.diffFilesKnown,
  diff_files_mean: t.diffFilesKnown === 0 ? null : round6(t.diffFilesSum / t.diffFilesKnown),
  diff_lines_known: t.diffLinesKnown,
  diff_lines_mean: t.diffLinesKnown === 0 ? null : round6(t.diffLinesSum / t.diffLinesKnown),
  usage_missing_known: t.usageMissingKnown,
  lane_overrides_known: t.laneOverrides,
  lane_override_reasons: t.laneOverrides === 0 ? null : topJobs(t.overrideReasons, 'reason', MAX_OVERRIDE_REASONS),
  market_rejected_known: t.marketRejected,
  market_rejected_reasons: t.marketRejected === 0 ? null : topJobs(t.rejectedReasons, 'reason', MAX_REJECTED_REASONS),
  market_decisions_known: t.marketDecisions,
  market_lane_known: t.marketLaneKnown,
  market_lane_agree: t.marketLaneAgree,
  market_lane_diverge: t.marketLaneDiverge,
  market_lane_none: t.marketLaneNone,
  market_lanes: t.marketLaneKnown === 0 ? null : topJobs(t.marketLaneLabels, 'lane', MAX_MARKET_LANES),
  market_preferred_known: t.marketPreferredKnown,
  market_preferred: t.marketPreferredKnown === 0 ? null : topJobs(t.marketPreferredLabels, 'lane', MAX_MARKET_PREFERRED),
  market_overrides_known: t.marketOverridesKnown,
  market_override_reasons: t.marketOverridesKnown === 0 ? null : topJobs(t.marketOverrideReasons, 'reason', MAX_OVERRIDE_REASONS),
  market_reasons_known: t.marketReasonsKnown,
  market_reasons: t.marketReasonsKnown === 0 ? null : topJobs(t.marketReasonLabels, 'reason', MAX_MARKET_REASONS),
  handoff_known: t.handoff,
  handoff_triggers: t.handoff === 0 ? null : topJobs(t.handoffTriggers, 'trigger', MAX_HANDOFF_TRIGGERS),
  provider_wall_known: t.providerWall,
  provider_wall_triggers: t.providerWall === 0 ? null : topJobs(t.providerWallTriggers, 'trigger', MAX_PROVIDER_WALL_TRIGGERS),
  pool_known: t.pool,
  pool_kinds: t.pool === 0 ? null : topJobs(t.poolKinds, 'kind', MAX_POOL_KINDS),
  pool_mem_free_known: t.poolMemFreeKnown,
  pool_mem_free_pct_mean: t.poolMemFreeKnown === 0 ? null : round6(t.poolMemFreeSum / t.poolMemFreeKnown),
  pool_swap_known: t.poolSwapKnown,
  pool_swap_gb_mean: t.poolSwapKnown === 0 ? null : round6(t.poolSwapSum / t.poolSwapKnown),
  pool_pressured: t.poolPressured,
  dupcheck_known: t.dupcheck,
  dupcheck_actions: t.dupcheck === 0 ? null : topJobs(t.dupcheckActions, 'action', MAX_DUPCHECK_LABELS),
  dupcheck_tags: t.dupcheck === 0 ? null : topJobs(t.dupcheckTags, 'tag', MAX_DUPCHECK_LABELS),
  red_master_known: t.redMaster,
  red_master_unresolved: t.redMasterUnresolved,
  red_master_minutes_to_fix_mean: t.redMasterFixKnown === 0 ? null : round6(t.redMasterFixSum / t.redMasterFixKnown),
  merge_queue_known: t.mergeQueue,
  merge_queue_blocked_known: t.mergeQueueBlocked,
  merge_queue_blocked_reasons: t.mergeQueueBlocked === 0 ? null : topJobs(t.mergeQueueBlockedReasons, 'reason', MAX_MERGE_QUEUE_REASONS),
  merge_queue_check_failures_known: t.mergeQueueCheckFailures,
  merge_queue_required_check_failures_known: t.mergeQueueRequiredCheckFailures,
  merge_queue_checks_passed_known: t.mergeQueueChecksPassed,
  merge_queue_conflicts_known: t.mergeQueueConflicts,
  merge_queue_retries_known: t.mergeQueueRetries,
  merge_queue_recuts_known: t.mergeQueueRecuts,
  repos_known: t.repos,
  repos: t.repos === 0 ? null : topJobs(t.repoLabels, 'repo', MAX_REPOS),
  node_outcomes_known: t.nodeOutcomes,
  node_verdicts: t.nodeOutcomes === 0 ? null : topJobs(t.nodeVerdicts, 'verdict', MAX_NODE_VERDICTS),
  session_pool_outcomes_known: t.sessionPoolOutcomes,
  session_pool_verdicts: t.sessionPoolOutcomes === 0 ? null : topJobs(t.sessionPoolVerdicts, 'verdict', MAX_SESSION_POOL_VERDICTS),
  recovery_children_known: t.recoveryChildren,
  recovery_reasons: t.recoveryChildren === 0 ? null : topJobs(t.recoveryReasons, 'reason', MAX_RECOVERY_REASONS),
  spawned_recovery_known: t.spawnedRecoveries,
  models_known: t.modelsKnown,
  models: t.modelsKnown === 0 ? null : topJobs(t.modelLabels, 'model', MAX_MODELS),
  tiers_known: t.tiersKnown,
  tiers: t.tiersKnown === 0 ? null : topJobs(t.tierLabels, 'tier', MAX_TIERS),
  sublanes_known: t.sublanesKnown,
  sublanes: t.sublanesKnown === 0 ? null : topJobs(t.sublaneLabels, 'sublane', MAX_SUBLANES),
  batch_members_known: t.batchMembers,
  batch_size_known: t.batchSizeKnown,
  batch_size_mean: t.batchSizeKnown === 0 ? null : round6(t.batchSizeSum / t.batchSizeKnown),
  areas_known: t.areasKnown,
  areas: t.areasKnown === 0 ? null : topJobs(t.areaLabels, 'area', MAX_AREAS),
  market_view_known: t.marketViewKnown,
  market_view: t.marketViewKnown === 0 ? null : {
    utilization_known: t.marketViewUtilKnown,
    utilization_mean: t.marketViewUtilKnown === 0 ? null : round6(t.marketViewUtilSum / t.marketViewUtilKnown),
    empty_rate_known: t.marketViewEmptyKnown,
    empty_rate_mean: t.marketViewEmptyKnown === 0 ? null : round6(t.marketViewEmptySum / t.marketViewEmptyKnown),
    yield_rate_known: t.marketViewYieldKnown,
    yield_rate_mean: t.marketViewYieldKnown === 0 ? null : round6(t.marketViewYieldSum / t.marketViewYieldKnown),
    latency_known: t.marketViewLatencyKnown,
    latency_s_mean: t.marketViewLatencyKnown === 0 ? null : round6(t.marketViewLatencySum / t.marketViewLatencyKnown),
    postures: topJobs(t.marketViewPostures, 'posture', MAX_MARKET_VIEW_LABELS),
    cost_classes: topJobs(t.marketViewCostClasses, 'cost_class', MAX_MARKET_VIEW_LABELS),
  },
  experiment_arms_known: t.experimentArmsKnown,
  experiment_arms: t.experimentArmsKnown === 0 ? null : rankExperimentArmCells(t.experimentArmCells),
  claimed_known: t.claimed,
  task_hash_known: taskIdentity.known,
  task_hash_repeat_jobs: taskIdentity.repeatJobs,
  prompt_hash_known: promptIdentity.known,
  prompt_hash_repeat_jobs: promptIdentity.repeatJobs,
  rebase_hash_known: rebaseIdentity.known,
  rebase_hash_repeat_jobs: rebaseIdentity.repeatJobs,
  base_sha_known: t.baseShaKnown,
  publish_inferred: t.publishInferred,
  };
};

/**
 * Groups by (work_class, lane). Missing, invalid or placeholder IDs are unclassified; merged:null is unknown and
 * excluded from evidence. A group below minSamples is refused and keeps its baseline. Otherwise the
 * weight moves toward the observed held-merge rate — merged outcomes recorded as reverted count as
 * known evidence but never as held merges — capped at maxShift and clamped to [0, 1]. Each proposal
 * also reports the group's other recorded outcome signals (CI verdicts, review load, cost, wall
 * time, merge latency, queue-admission wait, CI wall, publish-station
 * wait, token usage and its recorded breakdown composition, pass^k, dispatch lane
 * overrides, lane-hint blocking codes, market decision fidelity,
 * session-handoff advisories, classified launch-failure receipts,
 * provider-wall lane holds, slot-throttle detections, node-runner
 * and session-pool execution verdicts, claude-recovery spawn links,
 * merge-queue friction, the recorded repo mix, the recorded executor
 * model/tier/sublane composition, the recorded batch-session
 * membership and size, the market's recorded lane view, the recorded
 * dispatch-claim coverage and attempt-identity digests — including
 * the per-group repeat share of identities more than one member
 * carries — and the standing publish verdict's inferred flag)
 * as advisory evidence over
 * the same known cohort. Recorded lane-hint blocking codes
 * (`lane_hint_blocked_by`) tally per group as
 * `lane_blocked_known`/`lane_blocked_reasons` — the market's reasons
 * the hinted lane could not take the work. Recorded session-handoff
 * advisories (`handoff_trigger`) tally per group as
 * `handoff_known`/`handoff_triggers` — the provider-wall verdicts the
 * fleet recorded on the group's jobs — and the confirmed
 * autobackoff lane holds (`provider_wall_*`) tally as
 * `provider_wall_known`/`provider_wall_triggers`, the hold receipts
 * covering the auth walls advisories never see.
 */
export function proposeRouterWeights(outcomes: readonly RouterOutcome[], opts: RouterWeightProposalOptions = {}): RouterWeightProposalSet {
  const minSamples = opts.minSamples ?? ROUTER_WEIGHT_DEFAULT_MIN_SAMPLES;
  const maxShift = opts.maxShift ?? ROUTER_WEIGHT_DEFAULT_MAX_SHIFT;
  if (!Number.isSafeInteger(minSamples) || minSamples < 1) throw new RangeError('minSamples must be a positive safe integer');
  if (!Number.isFinite(maxShift) || maxShift <= 0 || maxShift > 1) throw new RangeError('maxShift must be in (0, 1]');

  const baselines = new Map<string, number>();
  for (const b of opts.baselines ?? []) {
    if (!isRouteId(b.work_class) || !isRouteId(b.lane) || !Number.isFinite(b.weight) || b.weight < 0 || b.weight > 1) {
      throw new RangeError('baseline needs route-ID work_class and lane and a weight in [0, 1]');
    }
    const key = JSON.stringify([b.work_class, b.lane]);
    if (baselines.has(key)) throw new RangeError('duplicate baseline for work_class and lane');
    baselines.set(key, b.weight);
  }

  const groups = new Map<string, { work_class: string; lane: string; known: number; merged: number; reverted: number; tally: WeightEvidenceTally }>();
  let known = 0, unknown = 0, unclassified = 0;
  let unknownEmpty = 0, unknownNonzeroExit = 0, unknownDiff = 0, unknownUnresolved = 0;
  const failureClasses = new Map<string, number>();
  const emptyClasses = new Map<string, number>();
  const taskOutcomes = new Map<string, number>();
  const skipReasons = new Map<string, number>();
  const emptyTags = new Map<string, number>();
  const dupcheckActionsUnknown = new Map<string, number>();
  const dupcheckTagsUnknown = new Map<string, number>();
  const deferReasons = new Map<string, number>();
  const noopReasons = new Map<string, number>();
  const marketReasons = new Map<string, number>();
  const marketRejectedReasons = new Map<string, number>();
  const marketLanesUnknown = new Map<string, number>();
  const marketPreferredUnknown = new Map<string, number>();
  const marketOverrideReasonsUnknown = new Map<string, number>();
  let unknownMarketLaneAgree = 0;
  let unknownMarketLaneDiverge = 0;
  let unknownMarketOverrides = 0;
  const handoffTriggersUnknown = new Map<string, number>();
  const handoffLanesUnknown = new Map<string, number>();
  const handoffTargetsUnknown = new Map<string, number>();
  const providerWallTriggersUnknown = new Map<string, number>();
  const providerWallLanesUnknown = new Map<string, number>();
  const providerWallPatternsUnknown = new Map<string, number>();
  const poolKindsUnknown = new Map<string, number>();
  const nodeVerdictsUnknown = new Map<string, number>();
  const sessionPoolVerdictsUnknown = new Map<string, number>();
  const crossReviewVerdictsUnknown = new Map<string, number>();
  const reviewLoadStatesUnknown = new Map<string, number>();
  const mergeQueueBlockedReasonsUnknown = new Map<string, number>();
  const publishClassesUnknown = new Map<string, number>();
  const launchFailReasonsUnknown = new Map<string, number>();
  const launchFailClassesUnknown = new Map<string, number>();
  const launchFailActionsUnknown = new Map<string, number>();
  const laneOverrideReasonsUnknown = new Map<string, number>();
  const laneBlockedReasonsUnknown = new Map<string, number>();
  const usageMissing = new Map<string, number>();
  const usageSources = new Map<string, number>();
  const repos = new Map<string, number>();
  let unknownSkipped = 0;
  let unknownDeferred = 0;
  let unknownNoop = 0;
  let unknownMarketRejected = 0;
  let unknownHandoffs = 0;
  let unknownProviderWalls = 0;
  let unknownPoolThrottles = 0;
  let unknownNodeOutcomes = 0;
  let unknownSessionPoolOutcomes = 0;
  let unknownSessionPoolCompleted = 0;
  let unknownCrossReviews = 0;
  let unknownReviewLoads = 0;
  let unknownReviewLoadFindingsSum = 0;
  let unknownReviewLoadFindingsKnown = 0;
  let unknownMergeQueue = 0;
  let unknownMergeQueueBlocked = 0;
  let unknownRedMasters = 0;
  let unknownMergeQueueCheckFailures = 0;
  let unknownMergeQueueRequiredCheckFailures = 0;
  let unknownMergeQueueChecksPassed = 0;
  let unknownMergeQueueConflicts = 0;
  let unknownMergeQueueRetries = 0;
  let unknownMergeQueueRecuts = 0;
  let unknownPublishVerdicts = 0;
  let unknownLaunchFailures = 0;
  let unknownLaneOverrides = 0;
  let unknownLaneBlocked = 0;
  let unknownClaimed = 0;
  let unknownDeferCovered = 0;
  let unknownNoopCovered = 0;
  let unknownPublishInferred = 0;
  for (const o of outcomes) {
    // Usage provenance is capture evidence, not merge evidence: every folded
    // outcome tallies its recorded labels — classified or not.
    if (o.usage_missing !== null) usageMissing.set(o.usage_missing, (usageMissing.get(o.usage_missing) ?? 0) + 1);
    if (o.usage_source !== null) usageSources.set(o.usage_source, (usageSources.get(o.usage_source) ?? 0) + 1);
    // Repo identity is capture evidence like usage provenance, not merge
    // evidence: every folded outcome tallies its recorded repo —
    // classified or not.
    if (o.repo !== null) repos.set(o.repo, (repos.get(o.repo) ?? 0) + 1);
    if (!isRouteId(o.work_class) || !isRouteId(o.lane)) { unclassified++; continue; }
    if (o.merged === null) {
      unknown++;
      // Finish productivity evidence explains the missing merge verdict:
      // empty:true means the run produced no diff, a nonzero exit_code means
      // the worker failed, and failure_class names the classified cause —
      // a finish row's classification or a dead launch's give_up reason.
      // A batch member's task_outcome is its finish boundary: the requeue
      // words (failed/deferred/unreported) are the recorded failure signal,
      // while done/skipped members still await their own publish verdict.
      // A standing skip-gate decline (skipped_empty/precheck_skip with no
      // later dispatch) is the recorded launch decision — the fleet chose
      // not to run the job — so it explains the missing verdict the same
      // way. A standing keep-queued verdict (dispatch_deferred,
      // recut_admission defer or precheck_parked with no later dispatch
      // or decline) is the recorded keep-queued decision — the fleet
      // chose to hold the job for a covering attempt or a bounded retry —
      // and explains it the same way. The fleet's recorded terminal
      // no-op verdict (an empty-family outcome phase — DONE-NOOP and kin —
      // that no later launch-decision receipt superseded) is the
      // recorded "no publishable work needed" decision: the job never
      // ran because the fleet already resolved its target, so it
      // explains the missing merge verdict the same way. A job carrying
      // none of them has no recorded launch decision — it finished
      // cleanly awaiting a verdict or is still in flight.
      const empty = o.empty === true;
      const nonzeroExit = o.exit_code !== null && o.exit_code !== 0;
      // The positive side of the same finish verdict: `empty === false`
      // is the measured nonzero-diff answer, and a positive recorded
      // diff_files/diff_lines is the same measurement's size evidence
      // for a producer that wrote the size without the boolean. A job
      // carrying either produced publishable work, so its missing
      // merge verdict is awaiting the publish/merge pipeline's
      // recorded verdict — it never explains the verdict away, so the
      // job stays in unknown_unresolved however this reads.
      const diff = o.empty === false
        || (o.diff_files !== null && o.diff_files > 0)
        || (o.diff_lines !== null && o.diff_lines > 0);
      const requeued = o.task_outcome !== null && TASK_OUTCOME_RETRY.has(o.task_outcome);
      const declined = o.skipped === true;
      const deferred = o.deferred === true;
      const noop = o.noop === true;
      const publishExplains = o.publish_class !== null && publishVerdictExplains(o.publish_class);
      if (empty) unknownEmpty++;
      if (nonzeroExit) unknownNonzeroExit++;
      if (diff) unknownDiff++;
      // The claim receipt is attempt provenance like the other
      // unexplained-cohort tallies: `claimed` marks the job's retained
      // window still carrying its dispatch claim row, splitting the
      // remainder into provably-dispatched work whose terminal outcome
      // stayed unrecorded versus jobs no claim row survived for — a
      // coverage-floor distinction that never feeds the unresolved
      // remainder.
      if (o.claimed) unknownClaimed++;
      if (o.failure_class !== null) failureClasses.set(o.failure_class, (failureClasses.get(o.failure_class) ?? 0) + 1);
      if (o.empty_class !== null) emptyClasses.set(o.empty_class, (emptyClasses.get(o.empty_class) ?? 0) + 1);
      if (o.task_outcome !== null) taskOutcomes.set(o.task_outcome, (taskOutcomes.get(o.task_outcome) ?? 0) + 1);
      if (o.empty_tag !== null) emptyTags.set(o.empty_tag, (emptyTags.get(o.empty_tag) ?? 0) + 1);
      // The dupcheck gate's recorded verdicts explain unresolved jobs
      // the same way the empty tag does: a skip decision is the gate's
      // own decline (paired with the jobs-ledger skipped_empty
      // receipt), a warn decision marks a launched-despite-warning
      // attempt whose merge verdict never landed, and an outcome tag
      // is the gate's post-hoc confirmation the work was already done.
      // Diagnostic context only — none of these reduce
      // unknown_unresolved, the same rule every side-ledger tally
      // follows.
      if (o.dupcheck_action != null) {
        dupcheckActionsUnknown.set(o.dupcheck_action, (dupcheckActionsUnknown.get(o.dupcheck_action) ?? 0) + 1);
      }
      if (o.dupcheck_tag != null) {
        dupcheckTagsUnknown.set(o.dupcheck_tag, (dupcheckTagsUnknown.get(o.dupcheck_tag) ?? 0) + 1);
      }
      if (declined) {
        unknownSkipped++;
        const key = o.skip_reason ?? (o.skip_code !== null ? `code:${o.skip_code}` : 'unlabeled');
        skipReasons.set(key, (skipReasons.get(key) ?? 0) + 1);
      }
      if (deferred) {
        unknownDeferred++;
        const key = o.defer_reason ?? 'unlabeled';
        deferReasons.set(key, (deferReasons.get(key) ?? 0) + 1);
        // The verdict's recorded cover cite is the dedupe machinery's
        // own answer to why the job stayed queued — another attempt
        // already covers the work. A link naming the job's own id is
        // the `active-attempt` self-cover (the job's own in-flight
        // attempt), excluded the same way foldCoverOutcomes' self_links
        // rule keeps it out of cover verdicts.
        if (o.defer_repeat_of !== null && o.defer_repeat_of !== o.job_id) unknownDeferCovered++;
      }
      if (noop) {
        unknownNoop++;
        const key = o.noop_reason ?? 'unlabeled';
        noopReasons.set(key, (noopReasons.get(key) ?? 0) + 1);
        // The no-op verdict's cover cite is the same recorded cover
        // link on the terminal-verdict side — the prior attempt the
        // recut/admission machinery resolved against — under the same
        // non-self rule.
        if (o.noop_repeat_of !== null && o.noop_repeat_of !== o.job_id) unknownNoopCovered++;
      }
      // The market's newest route_decision verdict is queue-side
      // diagnostic: each recorded reason code tallies once per job —
      // `no_runnable_lane`/`global_admission` read as capacity-blocked,
      // `preferred_lane`/`healthy_capacity` as routable-and-waiting.
      // It never feeds the unresolved remainder: a job with no terminal
      // productivity verdict stays unresolved however the market routed it.
      if (o.market_reasons !== null) {
        for (const code of o.market_reasons) {
          marketReasons.set(code, (marketReasons.get(code) ?? 0) + 1);
        }
      }
      // The market's per-lane rejection record is the same kind of
      // queue-side diagnostic: each job contributes each recorded
      // rejection code once however many lanes rejected it for it.
      // It never feeds the unresolved remainder.
      if (o.market_rejected !== null && o.market_rejected.length > 0) {
        unknownMarketRejected++;
        const rejectedCodes = new Set<string>();
        for (const entry of o.market_rejected) {
          if (entry.reasons === null) continue;
          for (const code of entry.reasons) rejectedCodes.add(code);
        }
        for (const code of rejectedCodes) {
          marketRejectedReasons.set(code, (marketRejectedReasons.get(code) ?? 0) + 1);
        }
      }
      // The market's chosen and preferred lanes plus its override
      // verdict are the same newest route_decision's routing intent at
      // lane granularity: which lane the market last sent each
      // unexplained job to, which lane the job declared, and the
      // market's own reason for picking off-preference — the
      // decision-side sibling of the claim-side lane_override tallies
      // below. Like market_reasons and market_rejected they are
      // queue-side diagnostic context: they name where the market
      // routed work that never recorded a merge verdict — and whether
      // the job ran where the market picked it — and never feed the
      // unresolved remainder.
      if (o.market_lane !== null) {
        marketLanesUnknown.set(o.market_lane, (marketLanesUnknown.get(o.market_lane) ?? 0) + 1);
        if (o.market_lane === o.lane) unknownMarketLaneAgree++;
        else unknownMarketLaneDiverge++;
      }
      if (o.market_preferred !== null) {
        marketPreferredUnknown.set(o.market_preferred, (marketPreferredUnknown.get(o.market_preferred) ?? 0) + 1);
      }
      if (o.market_override !== null) {
        unknownMarketOverrides++;
        marketOverrideReasonsUnknown.set(o.market_override, (marketOverrideReasonsUnknown.get(o.market_override) ?? 0) + 1);
      }
      // The fleet's session-handoff advisory is recorded provider-wall
      // evidence: a `rate-limit` verdict means the job's run attempt
      // died on a usage-limit wall with no usable work — the same kind
      // of recorded failure signal failure_class carries, so it
      // explains the missing merge verdict and leaves
      // unknown_unresolved. A `quota-exhausted` verdict is queue-side
      // context — the pending job's lane measured at zero quota —
      // tallied diagnostically like market_reasons and never a
      // reduction of the remainder.
      if (o.handoff_trigger !== null) {
        handoffTriggersUnknown.set(o.handoff_trigger, (handoffTriggersUnknown.get(o.handoff_trigger) ?? 0) + 1);
        if (o.handoff_trigger === 'rate-limit') unknownHandoffs++;
        // The advisory's lane and reroute target are the same
        // recorded evidence at finer grain: the walled/zero-quota
        // lane and, on quota-exhausted verdicts, the market's chosen
        // lane — the unknown cohort's only per-lane wall breakdown.
        // Both join independently in the bounded lane-id shape, so a
        // missing half tallies nothing rather than a guessed lane.
        if (o.handoff_lane !== null) {
          handoffLanesUnknown.set(o.handoff_lane, (handoffLanesUnknown.get(o.handoff_lane) ?? 0) + 1);
        }
        if (o.handoff_target !== null) {
          handoffTargetsUnknown.set(o.handoff_target, (handoffTargetsUnknown.get(o.handoff_target) ?? 0) + 1);
        }
      }
      // The fleet's autobackoff lane hold is the confirmed provider-wall
      // verdict: it only lands on a failed or no-work run (the auth
      // scanner additionally requires its auth_failures streak), so —
      // like a rate-limit handoff — it explains the missing merge
      // verdict for both trigger families and leaves unknown_unresolved.
      // A hold whose pattern stayed outside the producer's mirrored
      // tables still counts: the receipt is the verdict, the family
      // label is only its classification. The held lane and the
      // pattern signature tally beside the trigger — the pattern
      // names which provider wall fired (finer than the derived
      // family) and the lane which lane it held.
      if (o.provider_wall_pattern !== null) {
        unknownProviderWalls++;
        providerWallPatternsUnknown.set(o.provider_wall_pattern, (providerWallPatternsUnknown.get(o.provider_wall_pattern) ?? 0) + 1);
        if (o.provider_wall_trigger !== null) {
          providerWallTriggersUnknown.set(o.provider_wall_trigger, (providerWallTriggersUnknown.get(o.provider_wall_trigger) ?? 0) + 1);
        }
        if (o.provider_wall_lane !== null) {
          providerWallLanesUnknown.set(o.provider_wall_lane, (providerWallLanesUnknown.get(o.provider_wall_lane) ?? 0) + 1);
        }
      }
      // The slot-throttle detector's receipt is scan-time evidence,
      // not a terminal verdict: it fires on a log-tail pattern match
      // for any job whose `.base` still stands, so a recovered run,
      // an in-flight run and a finished run all carry it. Like the
      // market verdicts it is queue-side diagnostic — it tallies the
      // recorded throttle classes but never feeds the unresolved
      // remainder: the job's terminal state stays genuinely
      // unrecorded however the detector classified its log tail.
      if (o.pool_kind !== null) {
        unknownPoolThrottles++;
        poolKindsUnknown.set(o.pool_kind, (poolKindsUnknown.get(o.pool_kind) ?? 0) + 1);
      }
      // The node runner's finish row is the offloaded job's recorded
      // terminal execution verdict — node-pack jobs produce result
      // artifacts, not pull requests, so `merged` stays null however
      // the pack ended. All three verdict words are the fleet's
      // recorded answer to "did the work run": `failed`/`fenced` are
      // the attempt's recorded failure signal and `succeeded` is the
      // terminal success the node path exists to produce — each
      // explains the missing merge verdict the same way a failure
      // classification does, so every one leaves unknown_unresolved.
      if (o.node_outcome !== null) {
        unknownNodeOutcomes++;
        nodeVerdictsUnknown.set(o.node_outcome, (nodeVerdictsUnknown.get(o.node_outcome) ?? 0) + 1);
      }
      // The session pool's finish row is the pooled node-queue job's
      // recorded execution verdict — the sibling of the node-runner
      // join. `completed` is the pool's recorded terminal success (the
      // attempt's run returned a result reference the queue accepted),
      // the same kind of "work done through the offloaded path" answer
      // a node `succeeded` gives, so it explains the missing merge
      // verdict and leaves unknown_unresolved. `lease-expiry` is
      // transient by the producer's own contract — the pool stopped
      // or failed with the task still in flight and the work becomes
      // routable again uncompleted, so the job's next attempt's
      // outcome is still unrecorded and it stays unresolved however
      // the verdict tallies, the same rule a `retry` launch_failed
      // receipt follows.
      if (o.session_pool_outcome !== null) {
        unknownSessionPoolOutcomes++;
        sessionPoolVerdictsUnknown.set(o.session_pool_outcome, (sessionPoolVerdictsUnknown.get(o.session_pool_outcome) ?? 0) + 1);
        if (o.session_pool_outcome === 'completed') unknownSessionPoolCompleted++;
      }
      // The merge-queue join is queue-side diagnostic like the market
      // verdicts: each job's standing PR carried recorded merge-events
      // observations — blocked reasons, check failures, conflicts,
      // retries, recuts — explaining what the merge queue was doing
      // while the merge verdict stayed unrecorded. It never feeds the
      // unresolved remainder: a job still awaiting a merge verdict
      // stays unresolved however the queue treated its PR.
      if (o.merge_queue !== null) {
        unknownMergeQueue++;
        if (o.merge_queue.blocked_reasons.length > 0) {
          unknownMergeQueueBlocked++;
          for (const reason of o.merge_queue.blocked_reasons) {
            mergeQueueBlockedReasonsUnknown.set(reason, (mergeQueueBlockedReasonsUnknown.get(reason) ?? 0) + 1);
          }
        }
        if (o.merge_queue.check_failures > 0) unknownMergeQueueCheckFailures++;
        if (o.merge_queue.required_check_failures > 0) unknownMergeQueueRequiredCheckFailures++;
        if (o.merge_queue.checks_passed > 0) unknownMergeQueueChecksPassed++;
        if (o.merge_queue.conflicts > 0) unknownMergeQueueConflicts++;
        if (o.merge_queue.retries > 0) unknownMergeQueueRetries++;
        if (o.merge_queue.recuts > 0) unknownMergeQueueRecuts++;
      }
      // The red-master join is post-merge breakage evidence on the same
      // standing PR claim: an unknown-cohort job whose PR the merge
      // pipeline recorded as a red-default-branch culprit carries the
      // incident's own proof the merge landed — queue-side diagnostic
      // like the merge-queue join, never a merge verdict and never a
      // reduction of unknown_unresolved.
      if (o.red_master != null) unknownRedMasters++;
      // The cross-review join is review-gate context like the merge-queue
      // join: the standing PR's newest recorded cross-model verdict
      // (approve/reject the reviewer's answers, failed/skipped the
      // recorded non-verdicts) explains what the review gate saw while
      // the merge verdict stayed unrecorded — a `reject` is the recorded
      // reason the PR may never merge. It never feeds the unresolved
      // remainder: a review verdict is not a merge verdict, so the job
      // stays unresolved however the reviewer ruled.
      if (o.cross_review !== null) {
        unknownCrossReviews++;
        crossReviewVerdictsUnknown.set(o.cross_review.outcome, (crossReviewVerdictsUnknown.get(o.cross_review.outcome) ?? 0) + 1);
      }
      // The Devin review-gate observation join is review-load context
      // like the cross-review join: the standing PR's newest recorded
      // observation — `triggered` when the gate fired on the head,
      // `refused` when it declined — says how much automated review the
      // PR attracted while the merge verdict stayed unrecorded. Like
      // cross_review it is queue-side diagnostic: it tallies the gate
      // states and the findings coverage but never feeds the
      // unresolved remainder — a review observation is not a merge
      // verdict, so the job stays unresolved however the gate ruled.
      if (o.review_load !== null) {
        unknownReviewLoads++;
        reviewLoadStatesUnknown.set(o.review_load.state, (reviewLoadStatesUnknown.get(o.review_load.state) ?? 0) + 1);
        if (o.review_load.findings !== null) {
          unknownReviewLoadFindingsKnown++;
          unknownReviewLoadFindingsSum += o.review_load.findings;
        }
      }
      // The publish station's recorded verdict is the job's own answer
      // to "did a pull request get produced": `empty`/`archived`/
      // `denied`/`abort_*` are recorded non-PR dispositions — the
      // publish gate rendered a verdict that produced no pull request,
      // so the missing merge verdict is explained the same way a
      // failure classification is. `pr` means a PR opened and the
      // merge verdict is legitimately pending; `unknown` and
      // unrecognized labels carry no recorded disposition. Every
      // recorded class tallies diagnostically; only the explaining
      // subset leaves unknown_unresolved.
      if (o.publish_class !== null) {
        publishClassesUnknown.set(o.publish_class, (publishClassesUnknown.get(o.publish_class) ?? 0) + 1);
        if (publishExplains) unknownPublishVerdicts++;
        // The standing verdict's inferred flag splits the cohort's
        // publish evidence into the reaper's heuristic guess and
        // measured verdicts — diagnostic context like the class
        // tally, never a reduction of the remainder.
        if (o.publish_inferred === true) unknownPublishInferred++;
      }
      // The launch_failed receipt is attempt evidence like the pool and
      // provider-wall joins, not a standing verdict: the fold keeps the
      // newest recognized row and a later successful launch does not
      // supersede it. A `retry` receipt is transient backoff — the job
      // requeued and its next attempt's outcome is still unrecorded —
      // and a `give_up` receipt explains only through the reason its
      // failure_class already feeds. Like the slot-throttle detection
      // the tallies are queue-side diagnostic — they name which
      // unexplained jobs carry a recorded launch death and what killed
      // the launch — and never feed the unresolved remainder. Each
      // recorded word tallies once per job; class and action join only
      // inside their closed vocabularies, so a receipt missing either
      // contributes to the count and reason tally alone.
      if (o.launch_fail_reason !== null) {
        unknownLaunchFailures++;
        launchFailReasonsUnknown.set(o.launch_fail_reason, (launchFailReasonsUnknown.get(o.launch_fail_reason) ?? 0) + 1);
        if (o.launch_fail_class !== null) {
          launchFailClassesUnknown.set(o.launch_fail_class, (launchFailClassesUnknown.get(o.launch_fail_class) ?? 0) + 1);
        }
        if (o.launch_fail_action !== null) {
          launchFailActionsUnknown.set(o.launch_fail_action, (launchFailActionsUnknown.get(o.launch_fail_action) ?? 0) + 1);
        }
      }
      // The dispatch claim's lane-override record is the same kind of
      // queue-side routing diagnostic as the market verdicts: the
      // newest claim's recorded reason the launch left its hinted
      // lane (resource_fit/unknown_preference/preferred_lane_fallback
      // or the literal batch_session) plus, on solo claims, the
      // rejected preferred lane's blocking codes the claim spread
      // from the market's route_decision (lane_hint_blocked_by — a
      // recorded empty list is the market's "nothing blocked it"
      // verdict and batch_claim rows never carry the field, so only
      // a non-empty list counts as a recorded block). Each recorded
      // reason tallies once per job and each distinct blocking code
      // once however the claim's list overlaps. Like the market
      // verdicts they never feed the unresolved remainder: a job
      // still awaiting a merge verdict stays unresolved however the
      // claim routed it — the tallies name which unexplained jobs
      // were dispatched off-hint and what the market recorded
      // against the refused lane.
      if (o.lane_override !== null) {
        unknownLaneOverrides++;
        laneOverrideReasonsUnknown.set(o.lane_override, (laneOverrideReasonsUnknown.get(o.lane_override) ?? 0) + 1);
      }
      if (o.lane_hint_blocked_by !== null && o.lane_hint_blocked_by.length > 0) {
        unknownLaneBlocked++;
        const blockedCodes = new Set<string>();
        for (const code of o.lane_hint_blocked_by) blockedCodes.add(code);
        for (const code of blockedCodes) {
          laneBlockedReasonsUnknown.set(code, (laneBlockedReasonsUnknown.get(code) ?? 0) + 1);
        }
      }
      if (!empty && !nonzeroExit && o.failure_class === null && !requeued && !declined && !deferred && !noop && o.handoff_trigger !== 'rate-limit' && o.provider_wall_pattern === null && o.node_outcome === null && o.session_pool_outcome !== 'completed' && !publishExplains) unknownUnresolved++;
      continue;
    }
    const key = JSON.stringify([o.work_class, o.lane]);
    const g = groups.get(key) ?? { work_class: o.work_class, lane: o.lane, known: 0, merged: 0, reverted: 0, tally: freshTally() };
    g.known++;
    if (o.merged) {
      if (o.reverted === true) g.reverted++;
      else g.merged++;
    }
    const t = g.tally;
    if (o.ci_first_pass !== null) { t.ciKnown++; if (o.ci_first_pass) t.ciPass++; }
    // The cross-review join is the standing PR's newest recorded
    // cross-model verdict — approve/reject are the reviewer's answers,
    // failed/skipped the recorded non-verdicts. Advisory context: it
    // tallies the verdict mix, never the weight.
    if (o.cross_review !== null) {
      t.crossReviewKnown++;
      if (o.cross_review.outcome === 'approve') t.crossApprove++;
      else if (o.cross_review.outcome === 'reject') t.crossReject++;
      else if (o.cross_review.outcome === 'failed') t.crossFailed++;
      else t.crossSkipped++;
    }
    // The review-signal join is producer-side load evidence like
    // cross_review: the standing PR's newest recorded Devin review-gate
    // observation — how much automated review the head attracted —
    // tallied as advisory context, never the weight. A 'refused'
    // observation carries no findings by contract and counts toward the
    // state tally only; a null findings count (fetch failed) is unknown,
    // never a zero.
    if (o.review_load !== null) {
      t.reviewLoadKnown++;
      if (o.review_load.state === 'triggered') t.reviewLoadTriggered++;
      else t.reviewLoadRefused++;
      if (o.review_load.findings !== null) {
        t.reviewLoadFindingsKnown++;
        t.reviewLoadFindingsSum += o.review_load.findings;
      }
    }
    if (o.cost_usd !== null) { t.costKnown++; t.costSum += o.cost_usd; }
    if (o.wall_s !== null) { t.wallKnown++; t.wallSum += o.wall_s; }
    if (o.ttm_s !== null) { t.ttmKnown++; t.ttmSum += o.ttm_s; }
    if (o.queue_wait_s !== null) { t.queueWaitKnown++; t.queueWaitSum += o.queue_wait_s; }
    if (o.ci_wall_s !== null) { t.ciWallKnown++; t.ciWallSum += o.ci_wall_s; }
    if (o.publish_wait_s !== null) { t.publishWaitKnown++; t.publishWaitSum += o.publish_wait_s; }
    if (o.lane_hint_blocked_by !== null && o.lane_hint_blocked_by.length > 0) {
      t.laneBlocked++;
      for (const code of o.lane_hint_blocked_by) {
        t.blockedReasons.set(code, (t.blockedReasons.get(code) ?? 0) + 1);
      }
    }
    if (o.tokens_total !== null) { t.tokensKnown++; t.tokensSum += o.tokens_total; }
    // The token breakdown behind tokens_total — the finish row's
    // recorded usage block kept newest-explicit-wins as
    // o.tokens_in/out/cache_read/cache_write. The same validity
    // rule the token-mix outcome fold applies gates the share
    // means: all four figures recorded, non-negative, a positive
    // tokens_total and cache_read + cache_write <= tokens_in so
    // fresh input cannot go negative. A group whose jobs recorded
    // only the total (the tokens-line meter writes no breakdown)
    // keeps its tokens_known coverage but contributes no mix
    // evidence — coverage, never failure.
    if (o.tokens_in !== null && o.tokens_out !== null && o.tokens_cache_read !== null && o.tokens_cache_write !== null
        && o.tokens_in >= 0 && o.tokens_out >= 0 && o.tokens_cache_read >= 0 && o.tokens_cache_write >= 0
        && o.tokens_total !== null && o.tokens_total > 0 && o.tokens_cache_read + o.tokens_cache_write <= o.tokens_in) {
      t.tokenMixKnown++;
      t.tokenFreshSum += (o.tokens_in - o.tokens_cache_read - o.tokens_cache_write) / o.tokens_total;
      t.tokenReadSum += o.tokens_cache_read / o.tokens_total;
      t.tokenWriteSum += o.tokens_cache_write / o.tokens_total;
      t.tokenOutSum += o.tokens_out / o.tokens_total;
    }
    if (o.passk !== null) { t.passkKnown++; t.passkSum += o.passk; }
    if (o.acus !== null) { t.acusKnown++; t.acusSum += o.acus; }
    if (o.pool_pct_used !== null) { t.poolPctKnown++; t.poolPctSum += o.pool_pct_used; }
    if (o.modeled_cost_usd !== null) { t.modeledCostKnown++; t.modeledCostSum += o.modeled_cost_usd; }
    if (o.launch_cost_status !== null) {
      t.launchCost++;
      if (o.launch_cost_status === 'measured') t.launchCostMeasured++;
      if (o.launch_peak_processes !== null) { t.launchPeakKnown++; t.launchPeakSum += o.launch_peak_processes; }
      if (o.launch_mean_cpu_pct !== null) { t.launchCpuKnown++; t.launchCpuSum += o.launch_mean_cpu_pct; }
      if (o.launch_peak_cpu_pct !== null) { t.launchCpuPeakKnown++; t.launchCpuPeakSum += o.launch_peak_cpu_pct; }
    }
    // The launch receipt's host vitals are the dispatch environment
    // behind the group's merge evidence — the same newest-launch-stands
    // pair the launch-pressure cohort feed reads, kept as per-signal
    // coverage and means like every other evidence field. The
    // pressured count applies the fleet's own MEMORY_GUARD severe
    // legs — the same lines launch-pressure-backlog's pressured
    // cohort uses — so a group whose merges were dispatched under
    // recorded host pressure reads differently than one built on
    // headroom launches. Advisory context, never the weight.
    if (o.launch_mem_free_pct !== null) { t.launchMemFreeKnown++; t.launchMemFreeSum += o.launch_mem_free_pct; }
    if (o.launch_swap_gb !== null) { t.launchSwapKnown++; t.launchSwapSum += o.launch_swap_gb; }
    if ((o.launch_mem_free_pct !== null && o.launch_mem_free_pct < MEMORY_GUARD.lowFreePct)
        || (o.launch_swap_gb !== null && o.launch_swap_gb > MEMORY_GUARD.swapBackstopGb)) t.launchPressured++;
    // The launch_failed receipt is attempt evidence like the pool and
    // provider-wall joins: the outcome fold keeps the newest recognized
    // row and a later successful launch does not supersede it, so a
    // resolved job still carries the recorded death of an earlier
    // attempt — the launch churn the group's held-merge tally
    // otherwise hides. Each recorded word tallies once per job;
    // class, action and attempt join only inside their closed
    // vocabularies, matching the unknown cohort's tallies, and the
    // attempt mean reports the receipt's recorded cumulative failure
    // depth under the job+prompt key. Advisory context, never the
    // weight.
    if (o.launch_fail_reason !== null) {
      t.launchFailures++;
      t.launchFailReasons.set(o.launch_fail_reason, (t.launchFailReasons.get(o.launch_fail_reason) ?? 0) + 1);
      if (o.launch_fail_class !== null) {
        t.launchFailClasses.set(o.launch_fail_class, (t.launchFailClasses.get(o.launch_fail_class) ?? 0) + 1);
      }
      if (o.launch_fail_action !== null) {
        t.launchFailActions.set(o.launch_fail_action, (t.launchFailActions.get(o.launch_fail_action) ?? 0) + 1);
      }
      if (o.launch_fail_attempt !== null) { t.launchFailAttemptKnown++; t.launchFailAttemptSum += o.launch_fail_attempt; }
    }
    if (o.diff_files !== null) { t.diffFilesKnown++; t.diffFilesSum += o.diff_files; }
    if (o.diff_lines !== null) { t.diffLinesKnown++; t.diffLinesSum += o.diff_lines; }
    if (o.usage_missing !== null) t.usageMissingKnown++;
    if (o.lane_override !== null) {
      t.laneOverrides++;
      t.overrideReasons.set(o.lane_override, (t.overrideReasons.get(o.lane_override) ?? 0) + 1);
    }
    if (o.market_rejected !== null && o.market_rejected.length > 0) {
      t.marketRejected++;
      const rejectedCodes = new Set<string>();
      for (const entry of o.market_rejected) {
        if (entry.reasons === null) continue;
        for (const code of entry.reasons) rejectedCodes.add(code);
      }
      for (const code of rejectedCodes) {
        t.rejectedReasons.set(code, (t.rejectedReasons.get(code) ?? 0) + 1);
      }
    }
    // The market's route_decision verdict is decision-side intent, not the
    // launch record: `market_lane` is the lane the market last chose for
    // the job while `lane` (the group key) is where it actually ran — a
    // later hysteresis release, batch move or lane change can legitimately
    // diverge. Any recorded market_* field means the job's newest decision
    // row named it; a decision that chose no lane yet still ran is an
    // off-market arrival. Advisory context like lane_overrides_known: it
    // shows where the group's merge evidence came from, never the weight.
    if (o.market_lane !== null || o.market_preferred !== null || o.market_override !== null ||
        o.market_reasons !== null || o.market_rejected !== null) {
      t.marketDecisions++;
      if (o.market_lane === null) t.marketLaneNone++;
      else {
        t.marketLaneKnown++;
        if (o.market_lane === o.lane) t.marketLaneAgree++;
        else t.marketLaneDiverge++;
        t.marketLaneLabels.set(o.market_lane, (t.marketLaneLabels.get(o.market_lane) ?? 0) + 1);
      }
      // The same newest route_decision's hint, override verdict and
      // reason codes are the decision's why behind the chosen-lane
      // split above: which lane the job declared (`market_preferred`),
      // the market's own reason for picking off-preference
      // (`market_override`, the decision-side sibling of the
      // claim-side lane_override tally) and the recorded reason_codes
      // the decision resolved on. Each is queue-side diagnostic
      // context like the lane split — it names how the market decided
      // the group's work and never the weight. The hint joins only
      // when recorded (an open hint reads null inside the decision),
      // the override only when the market recorded one, and each
      // reason code once per job — a recorded empty list or missing
      // field contributes nothing, matching the unknown cohort's
      // market tallies.
      if (o.market_preferred !== null) {
        t.marketPreferredKnown++;
        t.marketPreferredLabels.set(o.market_preferred, (t.marketPreferredLabels.get(o.market_preferred) ?? 0) + 1);
      }
      if (o.market_override !== null) {
        t.marketOverridesKnown++;
        t.marketOverrideReasons.set(o.market_override, (t.marketOverrideReasons.get(o.market_override) ?? 0) + 1);
      }
      if (o.market_reasons !== null && o.market_reasons.length > 0) {
        t.marketReasonsKnown++;
        for (const code of o.market_reasons) {
          t.marketReasonLabels.set(code, (t.marketReasonLabels.get(code) ?? 0) + 1);
        }
      }
    }
    // The same newest route_decision's ranking_inputs entry for the
    // lane that ran is the market's recorded lane view — the
    // lane_view() snapshot choose() sorted on at that instant:
    // utilization/empty_rate/yield_rate/latency_s figures plus the
    // posture/cost_class labels (the view's quota-window signals —
    // advisory_utilization, deadline_lead_s,
    // spend_down_projected_unused_pct — stay untallied here). Advisory context like the other
    // market joins: it shows what the market itself read about the
    // lane behind the group's merge evidence — a rate built on lanes
    // the market read as saturated, slow or costly reads differently
    // than one on lanes it read as free — never the weight. Each
    // signal tallies its own coverage: a view whose entry parsed
    // without a figure counts toward market_view_known but no signal
    // cell.
    if (o.market_view !== null) {
      t.marketViewKnown++;
      const view = o.market_view;
      if (view.utilization !== null) { t.marketViewUtilKnown++; t.marketViewUtilSum += view.utilization; }
      if (view.empty_rate !== null) { t.marketViewEmptyKnown++; t.marketViewEmptySum += view.empty_rate; }
      if (view.yield_rate !== null) { t.marketViewYieldKnown++; t.marketViewYieldSum += view.yield_rate; }
      if (view.latency_s !== null) { t.marketViewLatencyKnown++; t.marketViewLatencySum += view.latency_s; }
      if (view.posture !== null) t.marketViewPostures.set(view.posture, (t.marketViewPostures.get(view.posture) ?? 0) + 1);
      if (view.cost_class !== null) t.marketViewCostClasses.set(view.cost_class, (t.marketViewCostClasses.get(view.cost_class) ?? 0) + 1);
    }
    if (o.handoff_trigger !== null) {
      t.handoff++;
      t.handoffTriggers.set(o.handoff_trigger, (t.handoffTriggers.get(o.handoff_trigger) ?? 0) + 1);
    }
    if (o.provider_wall_pattern !== null) {
      t.providerWall++;
      if (o.provider_wall_trigger !== null) {
        t.providerWallTriggers.set(o.provider_wall_trigger, (t.providerWallTriggers.get(o.provider_wall_trigger) ?? 0) + 1);
      }
    }
    if (o.pool_kind !== null) {
      t.pool++;
      t.poolKinds.set(o.pool_kind, (t.poolKinds.get(o.pool_kind) ?? 0) + 1);
    }
    // The pool receipt's host vitals are the detection-time environment
    // behind the group's throttle tally — the same newest-receipt-stands
    // pair the launch-vitals fold keeps for dispatch posture, kept as
    // per-signal coverage and means. The readings join independently of
    // the class (a row that recorded no vitals leaves both null), and
    // the pressured count applies the same MEMORY_GUARD severe legs
    // launch_pressured uses — a group's provider-limit detections
    // resting on a memory-pressured host read differently than ones
    // detected into headroom. Advisory context, never the weight.
    if (o.pool_mem_free_pct !== null) { t.poolMemFreeKnown++; t.poolMemFreeSum += o.pool_mem_free_pct; }
    if (o.pool_swap_gb !== null) { t.poolSwapKnown++; t.poolSwapSum += o.pool_swap_gb; }
    if ((o.pool_mem_free_pct !== null && o.pool_mem_free_pct < MEMORY_GUARD.lowFreePct)
        || (o.pool_swap_gb !== null && o.pool_swap_gb > MEMORY_GUARD.swapBackstopGb)) t.poolPressured++;
    // The dupcheck gate's standing decision and outcome tag are the
    // pre-launch duplicate screen's recorded verdicts — advisory
    // context like every other evidence field: a group's merges that
    // ran under a warn decision or its empties the gate confirmed
    // already_done read here, never the weight.
    if (o.dupcheck_action != null || o.dupcheck_tag != null) {
      t.dupcheck++;
      if (o.dupcheck_action != null) {
        t.dupcheckActions.set(o.dupcheck_action, (t.dupcheckActions.get(o.dupcheck_action) ?? 0) + 1);
      }
      if (o.dupcheck_tag != null) {
        t.dupcheckTags.set(o.dupcheck_tag, (t.dupcheckTags.get(o.dupcheck_tag) ?? 0) + 1);
      }
    }
    if (o.node_outcome !== null) {
      t.nodeOutcomes++;
      t.nodeVerdicts.set(o.node_outcome, (t.nodeVerdicts.get(o.node_outcome) ?? 0) + 1);
    }
    // The session pool's finish receipt is the pooled node-queue
    // job's recorded execution verdict — attempt evidence like the
    // node-runner join: a recorded verdict here means the job
    // reached its merge verdict through another path after a pool
    // attempt, so the tally shows how much of the group's
    // held-merge evidence survived session-pool execution. Advisory
    // context like every other evidence field, never the weight.
    if (o.session_pool_outcome !== null) {
      t.sessionPoolOutcomes++;
      t.sessionPoolVerdicts.set(o.session_pool_outcome, (t.sessionPoolVerdicts.get(o.session_pool_outcome) ?? 0) + 1);
    }
    // The claude-recovery join is attempt provenance like the other
    // evidence fields: the spawned child's recovery_parent/reason
    // tallies the respawn mix, and the parent's spawned_recovery
    // marker counts jobs that provably earned a respawn — advisory
    // context, never the weight.
    if (o.recovery_parent !== null) {
      t.recoveryChildren++;
      if (o.recovery_reason !== null) {
        t.recoveryReasons.set(o.recovery_reason, (t.recoveryReasons.get(o.recovery_reason) ?? 0) + 1);
      }
    }
    if (o.spawned_recovery === true) t.spawnedRecoveries++;
    if (o.merge_queue !== null) {
      t.mergeQueue++;
      if (o.merge_queue.blocked_reasons.length > 0) {
        t.mergeQueueBlocked++;
        for (const reason of o.merge_queue.blocked_reasons) {
          t.mergeQueueBlockedReasons.set(reason, (t.mergeQueueBlockedReasons.get(reason) ?? 0) + 1);
        }
      }
      if (o.merge_queue.check_failures > 0) t.mergeQueueCheckFailures++;
      if (o.merge_queue.required_check_failures > 0) t.mergeQueueRequiredCheckFailures++;
      if (o.merge_queue.checks_passed > 0) t.mergeQueueChecksPassed++;
      if (o.merge_queue.conflicts > 0) t.mergeQueueConflicts++;
      if (o.merge_queue.retries > 0) t.mergeQueueRetries++;
      if (o.merge_queue.recuts > 0) t.mergeQueueRecuts++;
    }
    // The red-master join is post-merge breakage evidence on the same
    // standing PR claim: a group's merges that observably broke the
    // default branch tally here — unresolved incidents and the
    // recorded fix spans as advisory context like every other
    // evidence field, never the weight. A recorded culprit is proof
    // the merge landed; the held-merge tally it still feeds is the
    // weight's own business.
    if (o.red_master != null) {
      t.redMaster++;
      if (o.red_master.minutes_to_fix === null) t.redMasterUnresolved++;
      else { t.redMasterFixKnown++; t.redMasterFixSum += o.red_master.minutes_to_fix; }
    }
    if (o.repo !== null) {
      t.repos++;
      t.repoLabels.set(o.repo, (t.repoLabels.get(o.repo) ?? 0) + 1);
    }
    // The recorded executor labels are attempt provenance like the
    // other evidence fields: the group's held-merge rate pools every
    // model the lane ran and every queue tier the jobs launched under,
    // so the composition behind the merge figure shows as advisory
    // context — never the weight. The outcome fold joins model/tier as
    // free strings, so overlong recorded values are skipped here,
    // never truncated into a misleading cell.
    if (o.model !== null && o.model.length <= MAX_EXECUTOR_LABEL_CHARS) {
      t.modelsKnown++;
      t.modelLabels.set(o.model, (t.modelLabels.get(o.model) ?? 0) + 1);
    }
    if (o.tier !== null && o.tier.length <= MAX_EXECUTOR_LABEL_CHARS) {
      t.tiersKnown++;
      t.tierLabels.set(o.tier, (t.tierLabels.get(o.tier) ?? 0) + 1);
    }
    // The recorded sublane label is the same kind of executor
    // provenance: dispatchd stamps it on every row of a broker-share
    // job, and a fable row's model field carries the lane's configured
    // launch label rather than the model that ran, so the sublane
    // word is the only recorded marker of which claude-pool share —
    // planning/orchestration vs catalog-model coding — produced the
    // group's merges. The outcome fold already bounds the label
    // through the job-tag identifier shape, so it tallies verbatim
    // like the other bounded labels. Advisory context, never the
    // weight.
    if (o.sublane !== null) {
      t.sublanesKnown++;
      t.sublaneLabels.set(o.sublane, (t.sublaneLabels.get(o.sublane) ?? 0) + 1);
    }
    // The batch-session join is execution context like the lane-override
    // and market joins: `batch` is the shared RQ-BATCH-* session id the
    // member's batch_claim/task_outcome receipts or its finish row's
    // bundle link recorded (a later solo claim or unbundled finish
    // clears it), and `batch_size` the session's recorded member count
    // resolved through the wrapper's own launch/finish rows — null
    // when they aged out of the retained tail. Members share one
    // session and end through the task_outcome word rather than a
    // per-member finish row, so a group's held-merge rate built partly
    // on batched work reads differently than one built on solo
    // dispatches — the batched share and session-size dose show as
    // advisory context, never the weight.
    if (o.batch !== null) t.batchMembers++;
    if (o.batch_size !== null) { t.batchSizeKnown++; t.batchSizeSum += o.batch_size; }
    // The batch claim's source-area label is the same receipt's
    // recorded code surface: `area_of` names the `src/<a>/<b>`,
    // `<top>/<a>`, `test/<a>` or `family:<PFX>` slice the shared
    // batch targeted, and the outcome fold already bounds it through
    // the telemetry channel's area-label shape, so it tallies
    // verbatim like the other bounded labels. Solo claims record no
    // area, so the count never exceeds the batched share — advisory
    // context, never the weight.
    if (o.area !== null) {
      t.areasKnown++;
      t.areaLabels.set(o.area, (t.areaLabels.get(o.area) ?? 0) + 1);
    }
    // The dispatch-stamped experiment labels are attempt provenance like
    // the executor composition: `ab`/`arm` are the router-queue line's
    // A/B experiment tag and arm name (the TERRA-AB-1 vocabulary
    // dispatchd's metric() stamps on every jobs.jsonl row), joined by
    // the outcome fold newest-recognized-wins in the bounded job-tag
    // shape. An experiment's arms are the comparison the fleet
    // actually runs, so a group's held-merge rate pooling control and
    // treatment reads differently than a single-arm cohort — the
    // (ab, arm) pair tallies per cell with the missing half null, the
    // same honest key foldExperimentArms uses. Advisory context like
    // every other evidence field, never the weight.
    if (o.ab !== null || o.arm !== null) {
      t.experimentArmsKnown++;
      const cellKey = JSON.stringify([o.ab, o.arm]);
      const cell = t.experimentArmCells.get(cellKey) ?? { ab: o.ab, arm: o.arm, jobs: 0 };
      cell.jobs++;
      t.experimentArmCells.set(cellKey, cell);
    }
    // The claim receipt and attempt-identity digests are attempt
    // provenance like the executor composition: `claimed` marks the
    // job's retained window still carrying its dispatch claim row —
    // claim/batch_claim on-hint claims count too, the receipt the
    // lane_override pair cannot express. The four identity fields are
    // the claim_identity digests dispatchd stamps on claim and
    // empty-gate skipped_empty rows — task_hash the normalized task
    // text's sha256 (stable across recuts, lanes and retry bases, the
    // empty gate's task_empty_repeat_24h key), prompt_hash the whole
    // prompt file's, base_sha the upstream base object id and
    // rebase_hash the rebase-request digest (RQ-DRAIN-PHX-REB-* only).
    // The digests tally per digest so a group's merge rate computed
    // over the same recorded identity twice — a re-cut or retried task
    // the dedupe machinery failed to keep to one attempt — reads as
    // the repeat share it is, the same repeat signal
    // foldAttemptIdentityOutcomes tallies fleet-wide scoped to the
    // group; base_sha is a qualifier of the identity, never an
    // identity of its own, so it tallies coverage only. The standing
    // publish verdict's inferred flag marks the reaper's heuristic
    // empty guess beside measured verdicts — the weaker evidence
    // class. Advisory context like every other evidence field, never
    // the weight.
    if (o.claimed) t.claimed++;
    if (o.task_hash !== null) t.taskHashes.set(o.task_hash, (t.taskHashes.get(o.task_hash) ?? 0) + 1);
    if (o.prompt_hash !== null) t.promptHashes.set(o.prompt_hash, (t.promptHashes.get(o.prompt_hash) ?? 0) + 1);
    if (o.rebase_hash !== null) t.rebaseHashes.set(o.rebase_hash, (t.rebaseHashes.get(o.rebase_hash) ?? 0) + 1);
    if (o.base_sha !== null) t.baseShaKnown++;
    if (o.publish_inferred === true) t.publishInferred++;
    groups.set(key, g);
    known++;
  }

  const proposals = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, g]): RouterWeightProposal => {
    const baseline = baselines.get(key) ?? ROUTER_WEIGHT_BASELINE;
    const base = { work_class: g.work_class, lane: g.lane, known_n: g.known, reverted_n: g.reverted,
      baseline_weight: baseline, evidence: evidenceOf(g.tally) };
    if (g.known < minSamples) {
      return { ...base, status: 'refused', reason: 'insufficient-evidence', proposed_weight: baseline, shift: 0 };
    }
    const proposed = clamp(baseline + clamp(g.merged / g.known - baseline, -maxShift, maxShift), 0, 1);
    return { ...base, status: 'proposed', reason: null, proposed_weight: round6(proposed), shift: round6(proposed - baseline) };
  });
  const topFailureClasses = topJobs(failureClasses, 'failure_class');
  const topEmptyClasses = topJobs(emptyClasses, 'empty_class');
  const topTaskOutcomes = topJobs(taskOutcomes, 'task_outcome');
  const topSkipReasons = topJobs(skipReasons, 'reason');
  const topEmptyTags = topJobs(emptyTags, 'tag');
  const topDupcheckActions = topJobs(dupcheckActionsUnknown, 'action', MAX_DUPCHECK_LABELS);
  const topDupcheckTags = topJobs(dupcheckTagsUnknown, 'tag', MAX_DUPCHECK_LABELS);
  const topDeferReasons = topJobs(deferReasons, 'reason');
  const topNoopReasons = topJobs(noopReasons, 'reason');
  const topMarketReasons = topJobs(marketReasons, 'reason');
  const topMarketRejectedReasons = topJobs(marketRejectedReasons, 'reason');
  const topMarketLanesUnknown = topJobs(marketLanesUnknown, 'lane', MAX_UNKNOWN_MARKET_LANES);
  const topMarketPreferredUnknown = topJobs(marketPreferredUnknown, 'lane', MAX_UNKNOWN_MARKET_LANES);
  const topMarketOverrideReasonsUnknown = topJobs(marketOverrideReasonsUnknown, 'reason');
  const topHandoffTriggers = topJobs(handoffTriggersUnknown, 'trigger', MAX_HANDOFF_TRIGGERS);
  const topHandoffLanes = topJobs(handoffLanesUnknown, 'lane', MAX_HANDOFF_LANES);
  const topHandoffTargets = topJobs(handoffTargetsUnknown, 'target', MAX_HANDOFF_TARGETS);
  const topProviderWallTriggers = topJobs(providerWallTriggersUnknown, 'trigger', MAX_PROVIDER_WALL_TRIGGERS);
  const topProviderWallLanes = topJobs(providerWallLanesUnknown, 'lane', MAX_PROVIDER_WALL_LANES);
  const topProviderWallPatterns = topJobs(providerWallPatternsUnknown, 'pattern', MAX_PROVIDER_WALL_PATTERNS);
  const topPoolKinds = topJobs(poolKindsUnknown, 'kind', MAX_POOL_KINDS);
  const topNodeVerdicts = topJobs(nodeVerdictsUnknown, 'verdict', MAX_NODE_VERDICTS);
  const topSessionPoolVerdicts = topJobs(sessionPoolVerdictsUnknown, 'verdict', MAX_SESSION_POOL_VERDICTS);
  const topCrossReviewVerdicts = topJobs(crossReviewVerdictsUnknown, 'verdict', MAX_CROSS_REVIEW_VERDICTS);
  const topReviewLoadStates = topJobs(reviewLoadStatesUnknown, 'state', MAX_REVIEW_LOAD_STATES);
  const topMergeQueueBlockedReasons = topJobs(mergeQueueBlockedReasonsUnknown, 'reason');
  const topPublishClasses = topJobs(publishClassesUnknown, 'publish_class', MAX_PUBLISH_CLASSES);
  const topLaunchFailReasons = topJobs(launchFailReasonsUnknown, 'reason');
  const topLaunchFailClasses = topJobs(launchFailClassesUnknown, 'class');
  const topLaunchFailActions = topJobs(launchFailActionsUnknown, 'action');
  const topLaneOverrideReasons = topJobs(laneOverrideReasonsUnknown, 'reason');
  const topLaneBlockedReasons = topJobs(laneBlockedReasonsUnknown, 'reason');
  const topUsageMissing = topJobs(usageMissing, 'usage_missing');
  const topUsageSources = topJobs(usageSources, 'usage_source');
  const topRepos = topJobs(repos, 'repo', MAX_REPOS);
  return { proposals, known_outcomes: known, unknown_outcomes: unknown, unclassified_outcomes: unclassified,
    unknown_empty: unknownEmpty, unknown_nonzero_exit: unknownNonzeroExit,
    unknown_diff: unknownDiff,
    unknown_failure_classes: topFailureClasses, unknown_empty_classes: topEmptyClasses,
    unknown_task_outcomes: topTaskOutcomes, unknown_skipped: unknownSkipped,
    unknown_skip_reasons: topSkipReasons, unknown_empty_tags: topEmptyTags,
    unknown_dupcheck_actions: topDupcheckActions, unknown_dupcheck_tags: topDupcheckTags,
    unknown_deferred: unknownDeferred, unknown_defer_reasons: topDeferReasons,
    unknown_noop: unknownNoop, unknown_noop_reasons: topNoopReasons,
    unknown_market_reasons: topMarketReasons,
    unknown_market_rejected: unknownMarketRejected,
    unknown_market_rejected_reasons: topMarketRejectedReasons,
    unknown_market_lanes: topMarketLanesUnknown,
    unknown_market_lane_agree: unknownMarketLaneAgree,
    unknown_market_lane_diverge: unknownMarketLaneDiverge,
    unknown_market_preferred: topMarketPreferredUnknown,
    unknown_market_overrides: unknownMarketOverrides,
    unknown_market_override_reasons: topMarketOverrideReasonsUnknown,
    unknown_handoffs: unknownHandoffs,
    unknown_handoff_triggers: topHandoffTriggers,
    unknown_handoff_lanes: topHandoffLanes,
    unknown_handoff_targets: topHandoffTargets,
    unknown_provider_walls: unknownProviderWalls,
    unknown_provider_wall_triggers: topProviderWallTriggers,
    unknown_provider_wall_lanes: topProviderWallLanes,
    unknown_provider_wall_patterns: topProviderWallPatterns,
    unknown_pool_throttles: unknownPoolThrottles,
    unknown_pool_kinds: topPoolKinds,
    unknown_node_outcomes: unknownNodeOutcomes,
    unknown_node_verdicts: topNodeVerdicts,
    unknown_session_pool_outcomes: unknownSessionPoolOutcomes,
    unknown_session_pool_verdicts: topSessionPoolVerdicts,
    unknown_session_pool_completed: unknownSessionPoolCompleted,
    unknown_cross_reviews: unknownCrossReviews,
    unknown_cross_review_verdicts: topCrossReviewVerdicts,
    unknown_review_loads: unknownReviewLoads,
    unknown_review_load_states: topReviewLoadStates,
    unknown_review_load_findings_sum: unknownReviewLoadFindingsSum,
    unknown_review_load_findings_known: unknownReviewLoadFindingsKnown,
    unknown_merge_queue: unknownMergeQueue,
    unknown_merge_queue_blocked: unknownMergeQueueBlocked,
    unknown_merge_queue_blocked_reasons: topMergeQueueBlockedReasons,
    unknown_merge_queue_check_failures: unknownMergeQueueCheckFailures,
    unknown_merge_queue_required_check_failures: unknownMergeQueueRequiredCheckFailures,
    unknown_merge_queue_checks_passed: unknownMergeQueueChecksPassed,
    unknown_merge_queue_conflicts: unknownMergeQueueConflicts,
    unknown_merge_queue_retries: unknownMergeQueueRetries,
    unknown_merge_queue_recuts: unknownMergeQueueRecuts,
    unknown_red_masters: unknownRedMasters,
    unknown_publish_verdicts: unknownPublishVerdicts,
    unknown_publish_classes: topPublishClasses,
    unknown_launch_failures: unknownLaunchFailures,
    unknown_launch_fail_reasons: topLaunchFailReasons,
    unknown_launch_fail_classes: topLaunchFailClasses,
    unknown_launch_fail_actions: topLaunchFailActions,
    unknown_lane_overrides: unknownLaneOverrides,
    unknown_lane_override_reasons: topLaneOverrideReasons,
    unknown_lane_blocked: unknownLaneBlocked,
    unknown_lane_blocked_reasons: topLaneBlockedReasons,
    unknown_claimed: unknownClaimed,
    unknown_defer_covered: unknownDeferCovered,
    unknown_noop_covered: unknownNoopCovered,
    unknown_publish_inferred: unknownPublishInferred,
    unknown_unresolved: unknownUnresolved,
    usage_missing: topUsageMissing, usage_sources: topUsageSources,
    repos: topRepos };
}

export interface RouterWeightProposalReport {
  schema: 'router.weight-proposals.v1';
  /** Always true: proposals are never applied to routing, rank, admission or weights.json. */
  advisory_only: true;
  as_of: string;
  source: {
    readonly pr: 6794;
    readonly head_sha: 'f9e484e87ec2d01f155cc280e818d2e98519dbe7';
    readonly recovered_from: 'src/core/router/tune.ts#proposeRouterWeights';
  };
  ledger: { state: RouterOutcomeRead['state']; path: string };
  /** True when the ledger exceeded the retained tail; outcome counts cover only the newest bytes. */
  truncated: boolean;
  /**
   * Health of the eval.lane-scores.v1 projection behind the per-group
   * passk evidence — the same read `phm router outcomes` reports as
   * eval_state. Anything but 'healthy' means no passk scores joined:
   * every group's passk_known reads 0 and passk_mean stays null, never
   * a zeroed or guessed eval figure.
   */
  eval_state: RouterOutcomeRead['eval_state'];
  /**
   * Health of the api-spend.jsonl tail behind spend-derived cost_usd —
   * the cost source for lanes whose jobs rows record no explicit cost
   * fields. Anything but 'read' means no spend costs joined; cost_known
   * then counts only explicit ledger cost evidence.
   */
  spend_state: RouterOutcomeRead['spend_state'];
  /** True when the spend tail was cut; spend-derived costs were withheld. */
  spend_truncated: boolean;
  /**
   * Health of the work-market.jsonl tail behind work_class joins. Anything
   * but 'read' means no market classes joined; groups reflect only
   * jobs-ledger-recorded classes (production ledgers record none).
   */
  market_state: RouterOutcomeRead['market_state'];
  /** True when the market tail was cut; joined classes cover only the newest bytes. */
  market_truncated: boolean;
  /**
   * Health of the empty-tags.jsonl tail behind empty_tag joins and the
   * unknown_empty_tags tally. Anything but 'read' means no tags joined —
   * unknown_empty_tags is then null (coverage unknown), never an empty
   * list claiming no empty jobs were tagged.
   */
  empty_tag_state: RouterOutcomeRead['empty_tag_state'];
  /** True when the empty-tags tail was cut; joined tags cover only the newest bytes. */
  empty_tag_truncated: boolean;
  /**
   * Health of the dupcheck.jsonl tail behind the dupcheck_* outcome
   * joins and the unknown_dupcheck_* tallies. Anything but 'read'
   * means no gate evidence joined — the tallies are then null
   * (coverage unknown), never an empty list claiming no dupcheck
   * verdicts were recorded.
   */
  dupcheck_state: RouterOutcomeRead['dupcheck_state'];
  /** True when the dupcheck tail was cut; joined evidence covers only the newest bytes. */
  dupcheck_truncated: boolean;
  /**
   * Health of the merge-events.jsonl tail behind merge_queue joins and
   * the unknown_merge_queue_* tallies. Anything but 'read' means no
   * merge-queue evidence joined — the tallies are then null (coverage
   * unknown), never an empty list claiming no merge friction was
   * recorded.
   */
  merge_events_state: RouterOutcomeRead['merge_events_state'];
  /** True when the merge-events tail was cut; joined evidence covers only the newest bytes. */
  merge_events_truncated: boolean;
  /**
   * Health of the red-master.jsonl tail behind the red_master outcome
   * joins and the unknown_red_masters tally. Anything but 'read' means
   * no incident evidence joined — the tally is then null (coverage
   * unknown), never 0 claiming no breakage was recorded.
   */
  red_master_state: RouterOutcomeRead['red_master_state'];
  /** True when the red-master tail was cut; joined incidents cover only the newest bytes. */
  red_master_truncated: boolean;
  /**
   * Health of the revert-outcomes.jsonl ledger behind scan-detected
   * revert joins. Anything but 'read' means no `phm fleet reverts
   * --record` detections joined — held-merge tallies then see only
   * jobs-ledger, authority-ledger and explicit revert evidence.
   */
  revert_ledger_state: RouterOutcomeRead['revert_ledger_state'];
  /**
   * Health of the authority ledger's verified evidence index behind the
   * authority revert join — the other `reverted` source beside
   * revert_ledger_state. Anything but 'read' means held-merge tallies see
   * partial or no authority-recorded reverts: 'broken' still counts the
   * hash-verified prefix (post-break reverts stay invisible), while
   * 'missing', 'unreadable' and 'skipped' contribute no authority keys.
   */
  authority_state: RouterOutcomeRead['authority_state'];
  /**
   * Health of the reward-signals.jsonl tail behind the reward-signal
   * joins — resolved merge verdicts recovered for jobs the bounded
   * jobs tail dropped plus pool_pct_used evidence. Anything but
   * 'read' means no reward rows joined; pool_pct_used then reads null
   * for every group, never a zeroed figure.
   */
  reward_state: RouterOutcomeRead['reward_state'];
  /** True when the reward tail was cut; joined evidence covers only the newest bytes. */
  reward_truncated: boolean;
  /**
   * Health of the launch-cost.jsonl tail behind the launch_cost_*
   * outcome joins and the per-group launch-cost evidence. Anything but
   * 'read' means no launch-cost rows joined — every group's
   * launch_cost_known reads 0 and the means stay null, never a
   * zeroed or guessed resource figure.
   */
  launch_cost_state: RouterOutcomeRead['launch_cost_state'];
  /** True when the launch-cost tail was cut; joined evidence covers only the newest bytes. */
  launch_cost_truncated: boolean;
  /**
   * Health of the cross-review.jsonl tail under the ASHLR home root
   * behind cross_review joins and the cross_review/unknown_cross_review_*
   * tallies. Anything but 'read' means no review verdicts joined — the
   * tallies then read 0/null, never an empty list claiming no reviews
   * were recorded.
   */
  cross_review_state: RouterOutcomeRead['cross_review_state'];
  /** True when the cross-review tail was cut; joined verdicts cover only the newest bytes. */
  cross_review_truncated: boolean;
  /**
   * Health of the review-signals.jsonl tail under the ASHLR home root
   * behind review_load joins and the per-group review_load tallies.
   * Anything but 'read' means no Devin review-gate observations joined —
   * the tallies then read 0/null, never an empty list claiming no
   * reviews were observed.
   */
  review_signal_state: RouterOutcomeRead['review_signal_state'];
  /** True when the review-signal tail was cut; joined observations cover only the newest bytes. */
  review_signal_truncated: boolean;
  /**
   * Health of the job-cost-model.jsonl tail behind the modeled_cost_usd
   * outcome joins and the per-group modeled-cost evidence. Anything but
   * 'read' means no cost-model rows joined — every group's
   * modeled_cost_known reads 0 and the mean stays null, never a
   * zeroed or guessed cost figure.
   */
  job_cost_state: RouterOutcomeRead['job_cost_state'];
  /** True when the job-cost-model tail was cut; joined modeled values cover only the newest bytes. */
  job_cost_truncated: boolean;
  /** 'unavailable' when the ledger was not read; counts are then null, never zero. */
  status: 'proposed' | 'insufficient-evidence' | 'unavailable';
  bounds: { min_samples: number; max_shift: number };
  known_outcomes: number | null;
  unknown_outcomes: number | null;
  unclassified_outcomes: number | null;
  /**
   * Why the merged:null cohort has no merge verdict, from finish-row
   * evidence — see RouterWeightProposalSet. Null when the ledger was not
   * read; counts are then unknown, never zero.
   */
  unknown_empty: number | null;
  unknown_nonzero_exit: number | null;
  /**
   * Jobs inside the unknown cohort whose recorded finish evidence
   * measured a nonzero diff — see RouterWeightProposalSet. Null when
   * the ledger was not read; 0 is a real measurement.
   */
  unknown_diff: number | null;
  /** Top recorded failure classifications inside the unknown cohort, by jobs — finish-row labels or dead-launch give_up reasons; empty when none recorded. */
  unknown_failure_classes: { failure_class: string; jobs: number }[] | null;
  /**
   * Top recorded finish-row empty_class verdicts inside the unknown
   * cohort, by jobs — dispatchd's classify_empty triage (no_diff/error/
   * unknown). Null when the ledger was not read; empty when none recorded.
   */
  unknown_empty_classes: { empty_class: string; jobs: number }[] | null;
  /**
   * Top recorded batch-member task_outcome words inside the unknown
   * cohort, by jobs — dispatchd's batcher.OUTCOMES vocabulary, the
   * member's finish boundary (failed/deferred/unreported requeued the
   * member; done/skipped await their own publish verdict). Null when the
   * ledger was not read; empty when none recorded.
   */
  unknown_task_outcomes: { task_outcome: string; jobs: number }[] | null;
  /**
   * Jobs inside the unknown cohort whose standing launch decision is a
   * recorded skip-gate decline — see RouterWeightProposalSet. Null when
   * the ledger was not read; 0 is a real measurement.
   */
  unknown_skipped: number | null;
  /**
   * Top recorded skip reasons inside the unknown cohort, by jobs — the
   * empty-gate labels, bounded `code` strings and `code:<n>` gate-code
   * compositions. Null when the ledger was not read; empty when none
   * recorded.
   */
  unknown_skip_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Top recorded empty tags inside the unknown cohort, by jobs — the
   * fleet's own why-it-ended-empty classification (already_done/pool_cap/
   * blocked/no_change_needed/unknown). Null when the ledger was not read
   * or the empty-tags ledger was not read (tag coverage unknown); empty
   * when the tags ledger was read and no unknown-cohort outcome carried
   * a tag.
   */
  unknown_empty_tags: { tag: string; jobs: number }[] | null;
  /**
   * Top recorded dupcheck-gate decisions inside the unknown cohort, by
   * jobs — see RouterWeightProposalSet. Null when the ledger was not
   * read or the dupcheck ledger was not read (gate coverage unknown);
   * empty when it was read and no unknown-cohort outcome carried a
   * decision.
   */
  unknown_dupcheck_actions: { action: string; jobs: number }[] | null;
  /**
   * Top recorded dupcheck outcome tags inside the unknown cohort, by
   * jobs — the gate's post-hoc confirmations. Null under the same
   * coverage rule as unknown_dupcheck_actions.
   */
  unknown_dupcheck_tags: { tag: string; jobs: number }[] | null;
  /**
   * Jobs inside the unknown cohort whose standing launch decision is a
   * recorded keep-queued verdict — see RouterWeightProposalSet.
   * Null when the ledger was not read; 0 is a real measurement.
   */
  unknown_deferred: number | null;
  /**
   * Top recorded keep-queued reasons inside the unknown cohort, by jobs —
   * `duplicate-request`, `recut-in-flight`, the precheck park reasons and
   * `unlabeled` for verdicts whose reason did not join. Null when the
   * ledger was not read; empty when none recorded.
   */
  unknown_defer_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Jobs inside the unknown cohort whose standing verdict is the fleet's
   * recorded terminal no-op — see RouterWeightProposalSet. Null when the
   * ledger was not read; 0 is a real measurement.
   */
  unknown_noop: number | null;
  /**
   * Top recorded no-op reasons inside the unknown cohort, by jobs —
   * `already-merged`, `target_pr_*`, `recut-already-merged`, the precheck
   * retirement labels and `unlabeled` for verdicts whose reason did not
   * join. Null when the ledger was not read; empty when none recorded.
   */
  unknown_noop_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Top recorded work-market `reason_codes` inside the unknown cohort,
   * by jobs — the market's routing verdict for each job's newest
   * route_decision row (see RouterWeightProposalSet). Null when the
   * ledger was not read; empty when read but no unknown-cohort outcome
   * carried market reasons.
   */
  unknown_market_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Jobs inside the unknown cohort whose newest route_decision recorded
   * a non-empty rejected_lanes list — see RouterWeightProposalSet.
   * Null when the ledger was not read; 0 is a real measurement.
   */
  unknown_market_rejected: number | null;
  /**
   * Top recorded market rejection codes inside the unknown cohort, by
   * jobs — each job contributes each code once however many lanes
   * rejected it for it (see RouterWeightProposalSet). Null when the
   * ledger was not read; empty when read but no unknown-cohort outcome
   * carried rejection codes.
   */
  unknown_market_rejected_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Top recorded market chosen lanes inside the unknown cohort, by
   * jobs — the newest route_decision's `chosen_lane` over jobs whose
   * decision named a lane (see RouterWeightProposalSet). Queue-side
   * routing-intent context only; never reduces unknown_unresolved.
   * Null when the ledger was not read; empty when read but no
   * unknown-cohort outcome carried a chosen lane.
   */
  unknown_market_lanes: { lane: string; jobs: number }[] | null;
  /**
   * Of the unknown cohort's jobs whose newest route_decision chose a
   * lane, those whose recorded lane equals the market's pick — see
   * RouterWeightProposalSet. Null when the ledger was not read; 0 is a
   * real measurement.
   */
  unknown_market_lane_agree: number | null;
  /**
   * Of the unknown cohort's jobs whose newest route_decision chose a
   * lane, those whose recorded lane differs from the market's pick —
   * see RouterWeightProposalSet. Null when the ledger was not read; 0
   * is a real measurement.
   */
  unknown_market_lane_diverge: number | null;
  /**
   * Top recorded market preferred lanes inside the unknown cohort, by
   * jobs — the newest route_decision's `preferred_lane` (see
   * RouterWeightProposalSet). Queue-side diagnostic context only;
   * never reduces unknown_unresolved. Same null/empty rule as
   * unknown_market_lanes.
   */
  unknown_market_preferred: { lane: string; jobs: number }[] | null;
  /**
   * Jobs inside the unknown cohort whose newest route_decision
   * recorded an override verdict — see RouterWeightProposalSet.
   * Queue-side diagnostic context only; never reduces
   * unknown_unresolved. Same null rule as unknown_market_lanes.
   */
  unknown_market_overrides: number | null;
  /**
   * Top recorded market override reasons inside the unknown cohort,
   * by jobs — the `market_override` codes over the same
   * unknown_market_overrides cohort (see RouterWeightProposalSet).
   * Diagnostic context only; never a reduction of
   * unknown_unresolved. Same null/empty rule as unknown_market_lanes.
   */
  unknown_market_override_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Jobs inside the unknown cohort whose recorded session-handoff
   * advisory is a `rate-limit` verdict — see RouterWeightProposalSet.
   * Reads jobs-ledger rows only, so the tally is real whenever the
   * jobs read succeeded. Null when the ledger was not read; 0 is a
   * real measurement.
   */
  unknown_handoffs: number | null;
  /**
   * Top recorded session-handoff trigger labels inside the unknown
   * cohort, by jobs — `rate-limit` attempt kills and `quota-exhausted`
   * pending-lane verdicts (see RouterWeightProposalSet). Null when the
   * ledger was not read; empty when none recorded.
   */
  unknown_handoff_triggers: { trigger: string; jobs: number }[] | null;
  /**
   * Top recorded session-handoff lane labels inside the unknown
   * cohort, by jobs — the advisory's walled/zero-quota lane (see
   * RouterWeightProposalSet). Null when the ledger was not read;
   * empty when none recorded.
   */
  unknown_handoff_lanes: { lane: string; jobs: number }[] | null;
  /**
   * Top recorded session-handoff reroute targets inside the unknown
   * cohort, by jobs — the market's chosen lane on `quota-exhausted`
   * verdicts (see RouterWeightProposalSet). Null when the ledger was
   * not read; empty when none recorded.
   */
  unknown_handoff_targets: { target: string; jobs: number }[] | null;
  /**
   * Jobs inside the unknown cohort carrying the fleet's recorded
   * provider-wall lane hold — see RouterWeightProposalSet. Reads
   * jobs-ledger rows only, so the tally is real whenever the jobs
   * read succeeded. Null when the ledger was not read; 0 is a real
   * measurement.
   */
  unknown_provider_walls: number | null;
  /**
   * Top recorded provider-wall trigger labels inside the unknown
   * cohort, by jobs — `usage-limit`/`auth-failure` (see
   * RouterWeightProposalSet). Null when the ledger was not read;
   * empty when none recorded.
   */
  unknown_provider_wall_triggers: { trigger: string; jobs: number }[] | null;
  /**
   * Top recorded provider-wall held-lane labels inside the unknown
   * cohort, by jobs (see RouterWeightProposalSet). Null when the
   * ledger was not read; empty when none recorded.
   */
  unknown_provider_wall_lanes: { lane: string; jobs: number }[] | null;
  /**
   * Top recorded provider-wall pattern ids inside the unknown
   * cohort, by jobs — the wall signature finer than the trigger
   * family (see RouterWeightProposalSet). Null when the ledger was
   * not read; empty when none recorded.
   */
  unknown_provider_wall_patterns: { pattern: string; jobs: number }[] | null;
  /**
   * Jobs inside the unknown cohort carrying the fleet's recorded
   * slot-throttle detection — dispatchd's `pool` receipts joined as
   * `pool_kind` (see RouterWeightProposalSet). Scan-time diagnostic
   * context only; never reduces unknown_unresolved. Reads
   * jobs-ledger rows only, so the tally is real whenever the jobs
   * read succeeded. Null when the ledger was not read; 0 is a real
   * measurement.
   */
  unknown_pool_throttles: number | null;
  /**
   * Top recorded pool throttle classes inside the unknown cohort, by
   * jobs — the producer's closed CLS vocabulary (`credits_exhausted`,
   * `usage_limit`, `model_capacity`, `rate_limit`). Diagnostic
   * context only; never a reduction of unknown_unresolved. Null when
   * the ledger was not read; empty when none recorded.
   */
  unknown_pool_kinds: { kind: string; jobs: number }[] | null;
  /**
   * Jobs inside the unknown cohort carrying the node runner's recorded
   * execution verdict — see RouterWeightProposalSet. The node-pack job's
   * terminal verdict (`succeeded`/`fenced`/`failed`) is its own answer
   * to "did the work run", so these jobs leave unknown_unresolved.
   * Reads jobs-ledger rows only, so the tally is real whenever the jobs
   * read succeeded. Null when the ledger was not read; 0 is a real
   * measurement.
   */
  unknown_node_outcomes: number | null;
  /**
   * Top recorded node-runner verdict words inside the unknown cohort,
   * by jobs — `succeeded`/`fenced`/`failed` (see
   * RouterWeightProposalSet). Null when the ledger was not read; empty
   * when none recorded.
   */
  unknown_node_verdicts: { verdict: string; jobs: number }[] | null;
  /**
   * Jobs inside the unknown cohort carrying the session pool's
   * recorded execution verdict — see RouterWeightProposalSet. Reads
   * jobs-ledger rows only, so the tally is real whenever the jobs
   * read succeeded. Null when the ledger was not read; 0 is a real
   * measurement.
   */
  unknown_session_pool_outcomes: number | null;
  /**
   * Top recorded session-pool verdict words inside the unknown
   * cohort, by jobs — `completed`/`lease-expiry` (see
   * RouterWeightProposalSet). Null when the ledger was not read;
   * empty when none recorded.
   */
  unknown_session_pool_verdicts: { verdict: string; jobs: number }[] | null;
  /**
   * Of unknown_session_pool_outcomes, jobs whose standing pool
   * verdict is the recorded `completed` word — the pool's terminal
   * success that explains the missing merge verdict (see
   * RouterWeightProposalSet). Null when the ledger was not read; 0
   * is a real measurement.
   */
  unknown_session_pool_completed: number | null;
  /**
   * Jobs inside the unknown cohort carrying the standing PR's newest
   * recorded cross-model review verdict — see RouterWeightProposalSet.
   * Review-gate context only; never reduces unknown_unresolved. Null
   * when the ledger was not read or the cross-review ledger was not
   * read (review coverage unknown); 0 is a real measurement when the
   * tail was read.
   */
  unknown_cross_reviews: number | null;
  /**
   * Top recorded cross-review verdict words inside the unknown cohort,
   * by jobs — `approve`/`reject`/`failed`/`skipped` (see
   * RouterWeightProposalSet). Null when the ledger was not read or
   * cross-review was not read; empty when read but no unknown-cohort
   * outcome carried a verdict.
   */
  unknown_cross_review_verdicts: { verdict: string; jobs: number }[] | null;
  /**
   * Jobs inside the unknown cohort carrying the standing PR's newest
   * recorded Devin review-gate observation — see
   * RouterWeightProposalSet. Review-load context only; never reduces
   * unknown_unresolved. Null when the ledger was not read or the
   * review-signal ledger was not read (observation coverage unknown);
   * 0 is a real measurement when the tail was read.
   */
  unknown_review_loads: number | null;
  /**
   * Top recorded review-gate states inside the unknown cohort, by
   * jobs — `triggered`/`refused` (see RouterWeightProposalSet). Null
   * when the ledger was not read or review-signals was not read;
   * empty when read but no unknown-cohort outcome carried an
   * observation.
   */
  unknown_review_load_states: { state: string; jobs: number }[] | null;
  /**
   * Summed findings counts over unknown_review_load_findings_known
   * observations inside the unknown cohort — the numerator of the
   * findings mean the report renders. Null when the ledger was not
   * read or review-signals was not read.
   */
  unknown_review_load_findings_sum: number | null;
  /**
   * Of unknown_review_loads, observations that recorded a findings
   * count — a `null` findings count (the fetch failed) stays unknown,
   * never a zero. Null when the ledger was not read or review-signals
   * was not read.
   */
  unknown_review_load_findings_known: number | null;
  /**
   * Jobs inside the unknown cohort carrying recorded merge-queue
   * evidence — see RouterWeightProposalSet. Queue-side diagnostic
   * context only; never reduces unknown_unresolved. Null when the
   * ledger was not read or the merge-events ledger was not read
   * (merge-queue coverage unknown); 0 is a real measurement when the
   * tail was read.
   */
  unknown_merge_queue: number | null;
  /** Of unknown_merge_queue, jobs whose recorded merge queue blocked the PR at least once. */
  unknown_merge_queue_blocked: number | null;
  /**
   * Top recorded merge-queue blocker codes inside the unknown cohort,
   * by jobs — each job contributes each reason once. Null when the
   * ledger was not read or merge-events was not read; empty when read
   * but no unknown-cohort outcome carried a blocked reason.
   */
  unknown_merge_queue_blocked_reasons: { reason: string; jobs: number }[] | null;
  /** Of unknown_merge_queue, jobs whose PR recorded at least one failed check observation. */
  unknown_merge_queue_check_failures: number | null;
  /** Of unknown_merge_queue, jobs whose PR recorded a merge-blocking (`required: true`) check failure. */
  unknown_merge_queue_required_check_failures: number | null;
  /** Of unknown_merge_queue, jobs whose PR recorded the `checks_passed` boundary verdict. */
  unknown_merge_queue_checks_passed: number | null;
  /** Of unknown_merge_queue, jobs whose PR recorded at least one merge conflict. */
  unknown_merge_queue_conflicts: number | null;
  /** Of unknown_merge_queue, jobs whose PR recorded at least one merge-retry request. */
  unknown_merge_queue_retries: number | null;
  /** Of unknown_merge_queue, jobs whose PR recorded at least one recut request. */
  unknown_merge_queue_recuts: number | null;
  /**
   * Jobs inside the unknown cohort whose standing pull request was a
   * recorded red-master culprit — the merge pipeline's
   * red-default-branch incident journal joined as `red_master`, proof
   * the merge landed and broke main. Reads the red-master side
   * ledger, so the tally is real only when that tail was read; null
   * when it was not, never 0 claiming no breakage was recorded.
   */
  unknown_red_masters: number | null;
  /**
   * Jobs inside the unknown cohort whose standing publish-station
   * verdict is a recorded non-PR disposition — see
   * RouterWeightProposalSet. Reads jobs-ledger rows only, so the
   * tally is real whenever the jobs read succeeded. Null when the
   * ledger was not read; 0 is a real measurement.
   */
  unknown_publish_verdicts: number | null;
  /**
   * Top recorded publish_class words inside the unknown cohort, by
   * jobs — every recorded verdict (`empty`/`archived`/`denied`/
   * `abort_*`/`pr`/`unknown`/bounded drift), most jobs first (see
   * RouterWeightProposalSet). Null when the ledger was not read;
   * empty when none recorded.
   */
  unknown_publish_classes: { publish_class: string; jobs: number }[] | null;
  /**
   * Jobs inside the unknown cohort carrying the fleet's recorded
   * classified launch-death receipt — see RouterWeightProposalSet.
   * Reads jobs-ledger rows only, so the tally is real whenever the
   * jobs read succeeded. Diagnostic context only: it never reduces
   * unknown_unresolved. Null when the ledger was not read; 0 is a
   * real measurement.
   */
  unknown_launch_failures: number | null;
  /**
   * Top recorded launch_failed `reason` labels inside the unknown
   * cohort, by jobs — most jobs first (see RouterWeightProposalSet).
   * Diagnostic context only; never a reduction of
   * unknown_unresolved. Null when the ledger was not read; empty
   * when none recorded.
   */
  unknown_launch_fail_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Top recorded launch_failed `class` words inside the unknown
   * cohort, by jobs — `retryable`/`permanent` over the receipts that
   * recorded one (see RouterWeightProposalSet). Diagnostic context
   * only; never a reduction of unknown_unresolved. Null when the
   * ledger was not read; empty when none recorded.
   */
  unknown_launch_fail_classes: { class: string; jobs: number }[] | null;
  /**
   * Top recorded launch_failed `action` words inside the unknown
   * cohort, by jobs — `retry` beside `give_up` (see
   * RouterWeightProposalSet). Diagnostic context only; never a
   * reduction of unknown_unresolved. Null when the ledger was not
   * read; empty when none recorded.
   */
  unknown_launch_fail_actions: { action: string; jobs: number }[] | null;
  /**
   * Unknown-cohort jobs whose standing dispatch claim recorded a
   * lane override (see RouterWeightProposalSet). Diagnostic context
   * only; never a reduction of unknown_unresolved. Null when the
   * ledger was not read; 0 is a real measurement — no unexplained
   * job's claim left its hinted lane.
   */
  unknown_lane_overrides: number | null;
  /**
   * Top recorded lane-override reason words inside the unknown
   * cohort (see RouterWeightProposalSet). Diagnostic context only;
   * never a reduction of unknown_unresolved. Null when the ledger
   * was not read; empty when none recorded.
   */
  unknown_lane_override_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Of unknown_lane_overrides, jobs whose standing claim recorded a
   * non-empty lane-hint blocking-code list (see
   * RouterWeightProposalSet). Diagnostic context only; never a
   * reduction of unknown_unresolved. Null when the ledger was not
   * read; 0 is a real measurement.
   */
  unknown_lane_blocked: number | null;
  /**
   * Top recorded lane-hint blocking codes inside the unknown cohort
   * (see RouterWeightProposalSet). Diagnostic context only; never a
   * reduction of unknown_unresolved. Null when the ledger was not
   * read; empty when none recorded.
   */
  unknown_lane_blocked_reasons: { reason: string; jobs: number }[] | null;
  /**
   * Unknown-cohort jobs whose retained window still carries the
   * dispatch claim receipt — see RouterWeightProposalSet. Reads
   * jobs-ledger rows only, so the tally is real whenever the jobs
   * read succeeded. Null when the ledger was not read; 0 is a real
   * measurement.
   */
  unknown_claimed: number | null;
  /**
   * Of unknown_deferred, jobs whose standing keep-queued verdict
   * cited a non-self covering attempt — see RouterWeightProposalSet.
   * Diagnostic context only; never a reduction of
   * unknown_unresolved. Null when the ledger was not read; 0 is a
   * real measurement.
   */
  unknown_defer_covered: number | null;
  /**
   * Of unknown_noop, jobs whose standing terminal no-op verdict
   * cited a non-self covering attempt — see RouterWeightProposalSet.
   * Diagnostic context only; never a reduction of
   * unknown_unresolved. Null when the ledger was not read; 0 is a
   * real measurement.
   */
  unknown_noop_covered: number | null;
  /**
   * Unknown-cohort jobs whose standing publish verdict was a
   * reaper-inferred empty — see RouterWeightProposalSet. Reads
   * jobs-ledger rows only, so the tally is real whenever the jobs
   * read succeeded. Diagnostic context only; never a reduction of
   * unknown_unresolved. Null when the ledger was not read; 0 is a
   * real measurement.
   */
  unknown_publish_inferred: number | null;
  unknown_unresolved: number | null;
  /**
   * Top recorded `usage_missing` labels across every folded outcome —
   * see RouterWeightProposalSet. Null when the ledger was not read;
   * empty when no outcome recorded a usage gap.
   */
  usage_missing: { usage_missing: string; jobs: number }[] | null;
  /**
   * Top recorded `usage_source` labels across every folded outcome —
   * see RouterWeightProposalSet. Null when the ledger was not read;
   * empty when no outcome recorded a measurement path.
   */
  usage_sources: { usage_source: string; jobs: number }[] | null;
  /**
   * Top recorded `repo` labels across every folded outcome — see
   * RouterWeightProposalSet. Null when the ledger was not read; empty
   * when read but no outcome recorded a repo.
   */
  repos: { repo: string; jobs: number }[] | null;
  /**
   * Health of the fleet controller's recorded lane-quality verdicts
   * (`route.quality.v1` receipts in `queue/fleet-controller.json`, read via
   * controller-quality.ts). 'unreported' means the caller supplied no read —
   * distinct from 'missing' (no state file) and 'invalid' (the file parsed
   * but quality_receipts did not match the recorded contract).
   */
  controller_quality_state: ControllerQualityState | 'unreported';
  /**
   * Newest validated route.quality.v1 receipt per lane — the verdicts the
   * controller is currently enforcing (or shadowing) for routing. Null
   * unless controller_quality_state==='read'; an empty array then means the
   * controller recorded no verdicts, a real measurement.
   */
  controller_quality: ControllerQualityReceipt[] | null;
  /** Receipt rows rejected during validation; null unless state==='read'. */
  controller_quality_invalid_rows: number | null;
  /**
   * Health of the outside-PR outcome journal tail behind the
   * community-seat tallies — non-fleet PR outcomes per attributed agent
   * (community-seats.ts). 'unreported' means the caller supplied no read —
   * distinct from 'missing' (no journal yet) and the degraded states.
   */
  community_seats_state: CommunitySeatsState | 'unreported';
  /** True when the journal tail was cut; seat counts cover the newest bytes only. */
  community_seats_truncated: boolean;
  /** Journal lines rejected by the parser; null unless state==='read'. */
  community_seats_ignored: number | null;
  /** Evidence window the seat tallies were folded under, in days; null unless state==='read'. */
  community_seats_window_days: number | null;
  /**
   * Per attributed-agent outside-PR tallies — prs/reverted/kept/unknown
   * merge verdicts plus closed/closed_ttc tallies for outside PRs closed
   * without merging (superseded close→reopen→merge closures excluded)
   * inside the window, the counted closures' own journaled review/CI/diff
   * evidence under the `closed_reviews_*`/`closed_ci_*`/`closed_diff_*`
   * fields, plus the journaled open→merge latency
   * (`ttm_known`/`ttm_minutes_mean`), review-evidence
   * (`reviews_known`/`reviewed`/`unreviewed`/`approved`/
   * `changes_requested`/`review_required`), check-rollup CI-verdict
   * (`ci_known`/`ci_passed`/`ci_failed`/`ci_pending`/`ci_none`) and
   * diff-size (`diff_known`/`diff_lines_mean`/`diff_files_mean`)
   * tallies, each with its own honest denominator; `model` is the seat's
   * single declared "Agent used:" model label or null (never a
   * gh-verified claim). Null unless community_seats_state==='read'; an
   * empty array then means no outside merges or closures were journaled
   * inside the window, a real measurement.
   */
  community_seats: CommunitySeatOutcome[] | null;
  /**
   * Per-area community outcome tallies over the same in-window
   * submission cohort — the journaled `areas` labels the sync's
   * bounded per-PR files read derived, folded by
   * `foldCommunityAreas` (community-seats.ts). `cells` lists each
   * recorded label's kept/reverted/unknown merge verdicts and
   * non-superseded closure count across every seat (a multi-area
   * submission counts once per label); `unknown`/`empty` count the
   * cohort's submissions whose `areas` was null (evidence never
   * captured) versus the recorded `[]` (no directory surface). Null
   * unless community_seats_state==='read'; advisory context only —
   * outside PRs carry no lane or work_class, so area cells never
   * enter a proposal group.
   */
  community_seats_areas: CommunityAreaTally | null;
  /**
   * Newest scan receipt's coverage fields — its journaled `at` (`scan_at`),
   * gh source state, revert-ledger state and degraded/partial repo reads.
   * Null when no scan row parsed or the journal was not read; the tallies
   * then carry no coverage context.
   */
  community_seats_coverage: CommunitySeatsCoverage | null;
  proposals: RouterWeightProposal[];
}

/** Wraps one bounded ledger read. Raw ledger rows are never copied into the report. */
export function buildRouterWeightProposalReport(read: RouterOutcomeRead, asOf: string, opts: RouterWeightProposalOptions = {}): RouterWeightProposalReport {
  if (!z.iso.datetime().safeParse(asOf).success) throw new RangeError('as_of must be an ISO-8601 UTC timestamp');
  const bounds = { min_samples: opts.minSamples ?? ROUTER_WEIGHT_DEFAULT_MIN_SAMPLES, max_shift: opts.maxShift ?? ROUTER_WEIGHT_DEFAULT_MAX_SHIFT };
  const controller = opts.controllerQuality ?? null;
  const seats = opts.communitySeats ?? null;
  const head = { schema: 'router.weight-proposals.v1' as const, advisory_only: true as const, as_of: asOf,
    source: ROUTER_WEIGHT_PROPOSAL_SOURCE, ledger: { state: read.state, path: read.path }, truncated: read.truncated,
    eval_state: read.eval_state, spend_state: read.spend_state, spend_truncated: read.spend_truncated,
    market_state: read.market_state, market_truncated: read.market_truncated,
    empty_tag_state: read.empty_tag_state, empty_tag_truncated: read.empty_tag_truncated,
    dupcheck_state: read.dupcheck_state, dupcheck_truncated: read.dupcheck_truncated,
    merge_events_state: read.merge_events_state, merge_events_truncated: read.merge_events_truncated,
    red_master_state: read.red_master_state, red_master_truncated: read.red_master_truncated,
    revert_ledger_state: read.revert_ledger_state,
    authority_state: read.authority_state,
    reward_state: read.reward_state, reward_truncated: read.reward_truncated,
    launch_cost_state: read.launch_cost_state, launch_cost_truncated: read.launch_cost_truncated,
    cross_review_state: read.cross_review_state, cross_review_truncated: read.cross_review_truncated,
    review_signal_state: read.review_signal_state, review_signal_truncated: read.review_signal_truncated,
    job_cost_state: read.job_cost_state, job_cost_truncated: read.job_cost_truncated,
    controller_quality_state: (controller?.state ?? 'unreported') as RouterWeightProposalReport['controller_quality_state'],
    controller_quality: controller?.state === 'read' ? controller.receipts : null,
    controller_quality_invalid_rows: controller?.state === 'read' ? controller.invalid_rows : null,
    // Community seats are an independent journal, not a jobs-ledger join:
    // they report whenever the caller supplied a read, even when the jobs
    // ledger itself was unavailable.
    community_seats_state: (seats?.state ?? 'unreported') as RouterWeightProposalReport['community_seats_state'],
    community_seats_truncated: seats?.state === 'read' ? seats.truncated : false,
    community_seats_ignored: seats?.state === 'read' ? seats.ignored_rows : null,
    community_seats_window_days: seats?.state === 'read' ? seats.window_days : null,
    community_seats: seats?.state === 'read' ? seats.seats : null,
    community_seats_areas: seats?.state === 'read' ? seats.areas : null,
    community_seats_coverage: seats?.state === 'read' ? seats.coverage : null,
    bounds };
  if (read.state !== 'read') {
    return { ...head, status: 'unavailable', known_outcomes: null, unknown_outcomes: null, unclassified_outcomes: null,
      unknown_empty: null, unknown_nonzero_exit: null, unknown_diff: null,
      unknown_failure_classes: null, unknown_empty_classes: null,
      unknown_task_outcomes: null, unknown_skipped: null, unknown_skip_reasons: null, unknown_empty_tags: null,
      unknown_dupcheck_actions: null, unknown_dupcheck_tags: null,
      unknown_deferred: null, unknown_defer_reasons: null, unknown_noop: null,
      unknown_noop_reasons: null, unknown_market_reasons: null,
      unknown_market_rejected: null, unknown_market_rejected_reasons: null,
      unknown_market_lanes: null, unknown_market_lane_agree: null,
      unknown_market_lane_diverge: null, unknown_market_preferred: null,
      unknown_market_overrides: null, unknown_market_override_reasons: null,
      unknown_handoffs: null, unknown_handoff_triggers: null,
      unknown_handoff_lanes: null, unknown_handoff_targets: null,
      unknown_provider_walls: null, unknown_provider_wall_triggers: null,
      unknown_provider_wall_lanes: null, unknown_provider_wall_patterns: null,
      unknown_pool_throttles: null, unknown_pool_kinds: null,
      unknown_node_outcomes: null, unknown_node_verdicts: null,
      unknown_session_pool_outcomes: null, unknown_session_pool_verdicts: null,
      unknown_session_pool_completed: null,
      unknown_cross_reviews: null, unknown_cross_review_verdicts: null,
      unknown_review_loads: null, unknown_review_load_states: null,
      unknown_review_load_findings_sum: null, unknown_review_load_findings_known: null,
      unknown_merge_queue: null, unknown_merge_queue_blocked: null,
      unknown_merge_queue_blocked_reasons: null,
      unknown_merge_queue_check_failures: null, unknown_merge_queue_required_check_failures: null,
      unknown_merge_queue_checks_passed: null, unknown_merge_queue_conflicts: null,
      unknown_merge_queue_retries: null, unknown_merge_queue_recuts: null,
      unknown_red_masters: null,
      unknown_publish_verdicts: null, unknown_publish_classes: null,
      unknown_launch_failures: null, unknown_launch_fail_reasons: null,
      unknown_launch_fail_classes: null, unknown_launch_fail_actions: null,
      unknown_lane_overrides: null, unknown_lane_override_reasons: null,
      unknown_lane_blocked: null, unknown_lane_blocked_reasons: null,
      unknown_claimed: null, unknown_defer_covered: null,
      unknown_noop_covered: null, unknown_publish_inferred: null,
      unknown_unresolved: null,
      usage_missing: null, usage_sources: null, repos: null, proposals: [] };
  }
  const set = proposeRouterWeights(read.outcomes, { ...opts, minSamples: bounds.min_samples, maxShift: bounds.max_shift });
  const status = set.proposals.some(p => p.status === 'proposed') ? 'proposed' : 'insufficient-evidence';
  return { ...head, status, known_outcomes: set.known_outcomes, unknown_outcomes: set.unknown_outcomes,
    unclassified_outcomes: set.unclassified_outcomes,
    unknown_empty: set.unknown_empty, unknown_nonzero_exit: set.unknown_nonzero_exit,
    unknown_diff: set.unknown_diff,
    unknown_failure_classes: set.unknown_failure_classes, unknown_empty_classes: set.unknown_empty_classes,
    unknown_task_outcomes: set.unknown_task_outcomes, unknown_skipped: set.unknown_skipped,
    unknown_skip_reasons: set.unknown_skip_reasons,
    // Tag coverage is only as good as the tags ledger read: anything but
    // 'read' leaves every empty_tag null, so the tally would claim "no
    // empty jobs tagged" when it only knows "tags unread" — report null.
    unknown_empty_tags: read.empty_tag_state === 'read' ? set.unknown_empty_tags : null,
    // The dupcheck tallies join through metrics/dupcheck.jsonl: anything
    // but 'read' means no gate evidence joined, so the tallies would
    // claim "no dupcheck verdicts recorded" when they only know "gate
    // ledger unread" — report null, the same rule empty_tags uses.
    unknown_dupcheck_actions: read.dupcheck_state === 'read' ? set.unknown_dupcheck_actions : null,
    unknown_dupcheck_tags: read.dupcheck_state === 'read' ? set.unknown_dupcheck_tags : null,
    unknown_deferred: set.unknown_deferred, unknown_defer_reasons: set.unknown_defer_reasons,
    // No-op verdicts are jobs-ledger rows like the skip and keep-queued
    // verdicts — no side-ledger join — so the tallies are real whenever
    // the jobs read succeeded.
    unknown_noop: set.unknown_noop, unknown_noop_reasons: set.unknown_noop_reasons,
    // Market reasons and the per-lane rejection record join through the
    // same work-market.jsonl tail as work_class: anything but 'read'
    // means no decision verdicts joined, so the tallies would claim "no
    // market reasons/rejections recorded" when they only know "market
    // unread" — report null, the same rule empty_tags uses.
    unknown_market_reasons: read.market_state === 'read' ? set.unknown_market_reasons : null,
    unknown_market_rejected: read.market_state === 'read' ? set.unknown_market_rejected : null,
    unknown_market_rejected_reasons: read.market_state === 'read' ? set.unknown_market_rejected_reasons : null,
    // The market's chosen/preferred lanes and override verdict join
    // through the same work-market.jsonl tail: anything but 'read'
    // means no decision intent joined, so the tallies would claim "no
    // market routing recorded" when they only know "market unread" —
    // report null, the same rule unknown_market_reasons uses.
    unknown_market_lanes: read.market_state === 'read' ? set.unknown_market_lanes : null,
    unknown_market_lane_agree: read.market_state === 'read' ? set.unknown_market_lane_agree : null,
    unknown_market_lane_diverge: read.market_state === 'read' ? set.unknown_market_lane_diverge : null,
    unknown_market_preferred: read.market_state === 'read' ? set.unknown_market_preferred : null,
    unknown_market_overrides: read.market_state === 'read' ? set.unknown_market_overrides : null,
    unknown_market_override_reasons: read.market_state === 'read' ? set.unknown_market_override_reasons : null,
    // Session-handoff advisories and autobackoff lane holds are
    // jobs-ledger rows like the skip, keep-queued and no-op verdicts —
    // no side-ledger join — so the tallies are real whenever the jobs
    // read succeeded.
    unknown_handoffs: set.unknown_handoffs,
    unknown_handoff_triggers: set.unknown_handoff_triggers,
    unknown_handoff_lanes: set.unknown_handoff_lanes,
    unknown_handoff_targets: set.unknown_handoff_targets,
    unknown_provider_walls: set.unknown_provider_walls,
    unknown_provider_wall_triggers: set.unknown_provider_wall_triggers,
    unknown_provider_wall_lanes: set.unknown_provider_wall_lanes,
    unknown_provider_wall_patterns: set.unknown_provider_wall_patterns,
    // Pool receipts are jobs-ledger rows like the skip, keep-queued,
    // no-op, handoff and provider-wall verdicts — no side-ledger join —
    // so the tallies are real whenever the jobs read succeeded.
    unknown_pool_throttles: set.unknown_pool_throttles,
    unknown_pool_kinds: set.unknown_pool_kinds,
    // Node-runner finish rows are jobs-ledger rows like the skip,
    // keep-queued, no-op, handoff, provider-wall and pool verdicts —
    // no side-ledger join — so the tallies are real whenever the jobs
    // read succeeded.
    unknown_node_outcomes: set.unknown_node_outcomes,
    unknown_node_verdicts: set.unknown_node_verdicts,
    // Session-pool finish rows are jobs-ledger rows like the skip,
    // keep-queued, no-op, handoff, provider-wall, pool and node
    // verdicts — no side-ledger join — so the tallies are real
    // whenever the jobs read succeeded.
    unknown_session_pool_outcomes: set.unknown_session_pool_outcomes,
    unknown_session_pool_verdicts: set.unknown_session_pool_verdicts,
    unknown_session_pool_completed: set.unknown_session_pool_completed,
    // Cross-review evidence joins through the same bounded
    // cross-review.jsonl tail under the ASHLR home root: anything but
    // 'read' means no review verdicts joined, so the tallies would
    // claim "no reviews recorded" when they only know "cross-review
    // unread" — report null, the same rule unknown_merge_queue uses.
    unknown_cross_reviews: read.cross_review_state === 'read' ? set.unknown_cross_reviews : null,
    unknown_cross_review_verdicts: read.cross_review_state === 'read' ? set.unknown_cross_review_verdicts : null,
    // Review-load evidence joins through the same bounded
    // review-signals.jsonl tail as the per-group review_load tallies:
    // anything but 'read' means no observations joined, so the tallies
    // would claim "no review-gate activity recorded" when they only
    // know "review-signals unread" — report null, the same rule
    // unknown_cross_reviews uses.
    unknown_review_loads: read.review_signal_state === 'read' ? set.unknown_review_loads : null,
    unknown_review_load_states: read.review_signal_state === 'read' ? set.unknown_review_load_states : null,
    unknown_review_load_findings_sum: read.review_signal_state === 'read' ? set.unknown_review_load_findings_sum : null,
    unknown_review_load_findings_known: read.review_signal_state === 'read' ? set.unknown_review_load_findings_known : null,
    // Merge-queue evidence joins through the same bounded
    // merge-events.jsonl tail: anything but 'read' means no merge_queue
    // joined, so the tallies would claim "no merge friction recorded"
    // when they only know "merge-events unread" — report null, the same
    // rule unknown_market_reasons and unknown_empty_tags use.
    unknown_merge_queue: read.merge_events_state === 'read' ? set.unknown_merge_queue : null,
    unknown_merge_queue_blocked: read.merge_events_state === 'read' ? set.unknown_merge_queue_blocked : null,
    unknown_merge_queue_blocked_reasons: read.merge_events_state === 'read' ? set.unknown_merge_queue_blocked_reasons : null,
    unknown_merge_queue_check_failures: read.merge_events_state === 'read' ? set.unknown_merge_queue_check_failures : null,
    unknown_merge_queue_required_check_failures: read.merge_events_state === 'read' ? set.unknown_merge_queue_required_check_failures : null,
    unknown_merge_queue_checks_passed: read.merge_events_state === 'read' ? set.unknown_merge_queue_checks_passed : null,
    unknown_merge_queue_conflicts: read.merge_events_state === 'read' ? set.unknown_merge_queue_conflicts : null,
    unknown_merge_queue_retries: read.merge_events_state === 'read' ? set.unknown_merge_queue_retries : null,
    unknown_merge_queue_recuts: read.merge_events_state === 'read' ? set.unknown_merge_queue_recuts : null,
    unknown_red_masters: read.red_master_state === 'read' ? set.unknown_red_masters : null,
    // Publish verdicts are jobs-ledger rows like the skip, keep-queued,
    // no-op, handoff, provider-wall, pool and node verdicts — no
    // side-ledger join — so the tallies are real whenever the jobs
    // read succeeded.
    unknown_publish_verdicts: set.unknown_publish_verdicts,
    unknown_publish_classes: set.unknown_publish_classes,
    // Launch-failed receipts are jobs-ledger rows like the skip,
    // keep-queued, no-op, handoff, provider-wall, pool, node and
    // publish verdicts — no side-ledger join — so the tallies are real
    // whenever the jobs read succeeded.
    unknown_launch_failures: set.unknown_launch_failures,
    unknown_launch_fail_reasons: set.unknown_launch_fail_reasons,
    unknown_launch_fail_classes: set.unknown_launch_fail_classes,
    unknown_launch_fail_actions: set.unknown_launch_fail_actions,
    // Claim lane-override receipts are jobs-ledger rows like the
    // launch-failure receipts — no side-ledger join — so the tallies
    // are real whenever the jobs read succeeded.
    unknown_lane_overrides: set.unknown_lane_overrides,
    unknown_lane_override_reasons: set.unknown_lane_override_reasons,
    unknown_lane_blocked: set.unknown_lane_blocked,
    unknown_lane_blocked_reasons: set.unknown_lane_blocked_reasons,
    // Claim receipts, cover cites and publish-verdict inferred flags
    // are jobs-ledger rows like the lane-override receipts — no
    // side-ledger join — so the tallies are real whenever the jobs
    // read succeeded.
    unknown_claimed: set.unknown_claimed,
    unknown_defer_covered: set.unknown_defer_covered,
    unknown_noop_covered: set.unknown_noop_covered,
    unknown_publish_inferred: set.unknown_publish_inferred,
    unknown_unresolved: set.unknown_unresolved,
    usage_missing: set.usage_missing, usage_sources: set.usage_sources,
    repos: set.repos,
    proposals: set.proposals };
}
