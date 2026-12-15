/**
 * `ashlr router outcomes` — read-only per-job outcome records folded from the
 * host metrics ledgers (metrics/jobs.jsonl joined with metrics/api-spend.jsonl
 * for cost_usd, metrics/work-market.jsonl for work_class and
 * metrics/empty-tags.jsonl for empty_tag) by src/core/router/outcomes.ts,
 * with the dispatcher's recorded repo cell folded as `repo`:
 * merge and revert state, CI
 * first pass, cost, wall time, recorded merge latency
 * (ttm_s), recorded queue-admission wait (queue_wait_s), recorded CI
 * wall seconds (ci_wall_s), recorded publish-station wait
 * (publish_wait_s), recorded token
 * usage (tokens_total plus the token breakdown,
 * ACU spend and usage provenance labels), the finish row's recorded diff
 * size (diff_files/diff_lines), the batch member's recorded
 * task_outcome word, the dispatch claim's recorded lane override
 * (lane_hint/lane_override), the dispatch-stamped job labels
 * (sublane/ab/arm — the fleet's recorded sublane word and the router
 * line's A/B experiment tag and arm), the work market's recorded routing verdict
 * (market_lane/market_preferred/market_override/market_reasons/
 * market_rejected/market_view, joined
 * from the same route_decision rows as work_class — market_view the
 * ranking_inputs snapshot for the lane that ran the job), the skip gate's
 * recorded launch decline
 * (skipped/skip_reason/skip_code), the fleet's recorded keep-queued
 * verdict (deferred/defer_reason/defer_repeat_of), the fleet's recorded
 * terminal no-op verdict
 * (noop/noop_reason/noop_repeat_of, folded from empty-family outcome
 * phases like DONE-NOOP), the fleet's recorded
 * session-handoff advisory
 * (handoff_trigger/handoff_lane/handoff_target, folded from
 * session-failover.v1 provider-wall receipts), the fleet's recorded
 * provider-wall lane hold
 * (provider_wall_trigger/provider_wall_pattern/provider_wall_lane,
 * folded from autobackoff_hold receipts), the fleet's recorded
 * slot-throttle detection
 * (pool_kind/pool_mem_free_pct/pool_swap_gb, folded from pool
 * receipts), the fleet's recorded launch-retry receipt
 * (launch_fail_reason/launch_fail_class/launch_fail_action/
 * launch_fail_attempt, folded from launch_failed receipts — the
 * launch_precheck reason/class/action/attempt vocabulary), the node
 * runner's recorded execution verdict
 * (node_outcome/node_id/node_pack, folded from phm-node-runner.v1
 * finish rows keyed on the logical jobId), the session pool's
 * recorded execution verdict
 * (session_pool_outcome/session_pool_id, folded from
 * fleet.session-pool.v1 finish rows keyed on the logical jobId),
 * the fleet's recorded
 * empty tag
 * (empty_tag, joined from metrics/empty-tags.jsonl), the merge queue's
 * recorded per-PR observations
 * (merge_queue, joined from metrics/merge-events.jsonl through the
 * job's unambiguous canonical PR claim — blocked reasons, check
 * failures, conflicts, retries, recuts, auto-merge state) and the
 * advisory pass^k join from eval.lane-scores.v1. The reward-signal
 * substrate under the ASHLR home root
 * (<ashlr>/metrics/reward-signals.jsonl) fills what the jobs fold
 * left null — resolved `merged`, `ttm_s` (only while the standing
 * verdict is a merge), `ci_wall_s`, `cost_usd`, `repo` — and supplies
 * `pool_pct_used`, the row's recorded subscription-pool percentage
 * points consumed (a different unit than cost_usd and acus), and the
 * launch-cost ledger's recorded first-minute resource probe
 * (launch_cost_status/launch_peak_processes/launch_mean_cpu_pct/
 * launch_peak_cpu_pct, joined from metrics/launch-cost.jsonl) and the
 * standing pull request's newest recorded cross-model review verdict
 * (cross_review, joined from <ashlr>/fleet/cross-review.jsonl through
 * the job's unambiguous canonical PR claim — the review record's
 * approve/reject/failed/skipped outcome, its `at` timestamp and its
 * recorded reason codes) and
 * the standing pull request's newest recorded Devin review-gate
 * observation (review_load, joined from <ashlr>/devin/review-signals.jsonl
 * through the same claim — the gate's triggered/refused state, the
 * recorded devin-bot findings count or null when the fetch failed, the
 * bounded sample size and the observation's `at`) and the merge
 * pipeline's recorded red-master incident for the standing pull
 * request (red_master, joined from metrics/red-master.jsonl through
 * the same claim — the incident's detection instant, culprit sha,
 * fix PR and detection→fix span, null while unresolved) and the
 * job-cost-model ledger's summed modeled spend estimate
 * (modeled_cost_usd, joined from metrics/job-cost-model.jsonl — the
 * subscription lanes' only per-job dollar figure, a modeled estimate
 * never summed with cost_usd). The report's `arms`
 * block rolls the dispatch-stamped `ab`/`arm` experiment labels up per
 * (ab, arm) pair — jobs, resolved, held and reverted merges, the
 * held-merge and revert rates, CI first-pass rate, mean cost, mean wall
 * and launch-failure receipt coverage and rates — folded by
 * foldExperimentArms over the whole retained window (not just the
 * --limit page). The report's `models` block rolls the recorded
 * per-job `model` label up per (lane, model) pair the same way — the
 * model-level merge/CI/cost/wall verdict the lane-pooled weight and
 * seat evidence cannot show, folded by foldModelOutcomes over the
 * whole retained window. The report's `lanes` block rolls the
 * recorded executor lane up per lane — jobs, resolved, held and
 * reverted merges, the held-merge rate, CI first-pass rate, mean
 * cost, mean wall and the recorded empty-finish rate — the
 * per-lane outcome verdict the per-job `lane=` label, the
 * (lane, model) split, the launch-window lane-yield weight and the
 * weight fold's (work_class, lane) proposals alone could not answer,
 * folded by foldLaneOutcomes over the whole retained window. The
 * report's `tiers` block rolls the
 * recorded queue `tier` label up per tier — jobs, resolved, held and
 * reverted merges, the held-merge rate, CI first-pass rate, mean
 * cost, mean wall and the recorded empty-finish rate — the
 * scope-budget verdict the per-job `tier=` label alone could not
 * answer, folded by foldTierOutcomes over the whole retained window.
 * The report's `repos` block rolls the recorded repo cell up per
 * repo — the same jobs, resolved, held, reverted, held-merge rate, CI
 * first-pass rate, mean cost, mean wall and empty-finish figures —
 * the per-repo outcome verdict the work market's repo_share attention
 * allocation and the per-job `repo=` label alone could not answer,
 * folded by foldRepoOutcomes over the whole retained window. The
 * report's `classes` block rolls the recorded work_class label up per
 * class — the same figures — the per-class outcome verdict the weight
 * fold's (work_class, lane) pairs, lane-auto-score's fused index and
 * the market's per-decision classification alone could not answer,
 * folded by foldWorkClassOutcomes over the whole retained window.
 * The report's `publishes` block rolls the publish station's recorded
 * `class` verdict up per class — jobs, resolved, held and reverted
 * merges, the held-merge rate, CI first-pass rate, mean cost, mean
 * wall, the recorded empty-finish rate and the count the reaper
 * inferred rather than measured — the publish-yield verdict the
 * per-job `publish_class=`/`publish_inferred=` labels and the
 * finish→publish wait boundary alone could not answer, folded by
 * foldPublishOutcomes over the whole retained window. The report's
 * `batch_sizes` block rolls the batch session's recorded member count
 * up per size — the same figures — the dose-response verdict the
 * per-job `batch_size=` label, the batch-membership cohort tallies
 * and the batcher's size constants alone could not answer, folded by
 * foldBatchSizeOutcomes over the whole retained window. The report's
 * `launch_failures` block rolls the launch_failed
 * receipt's recorded `reason` label up per reason — jobs, the
 * gave_up/retried action counts, the permanent/retryable class
 * counts, the mean recorded attempt, resolved, held and reverted
 * merges, the held-merge rate, CI first-pass rate, mean cost, mean
 * wall and the recorded empty-finish rate — the launch-churn verdict
 * the per-job `launch_fail_*` labels and failure_class's
 * give_up-only reason alone could not answer, folded by
 * foldLaunchFailureOutcomes over the whole retained window. The
 * report's `areas` block rolls the batch claim's recorded `area`
 * label up per source area — jobs, resolved, held and reverted
 * merges, the held-merge rate, CI first-pass rate, mean cost, mean
 * wall, the recorded empty-finish rate and the member task_outcome
 * word tallies — the per-area outcome verdict the batcher's
 * area_of grouping and the per-job `area=` label alone could not
 * answer, folded by foldBatchAreaOutcomes over the whole retained
 * window. The report's `empty_tags` block rolls the fleet's recorded
 * empty-job WHY tag up per tag — jobs, resolved, held and reverted
 * merges, the held-merge rate, CI first-pass rate, mean cost, mean
 * wall and the recorded empty-finish rate — the classifier-calibration
 * verdict the per-job `empty_tag=` label, the weight fold's
 * unknown-cohort diagnostic and the recurring-tag backlog's unjoined
 * counts alone could not answer, folded by foldEmptyTagOutcomes over
 * the whole retained window. The report's `provider_walls` block
 * rolls the fleet's recorded provider-wall lane holds up per
 * recorded (trigger, pattern) pair — jobs, resolved, held and
 * reverted merges, the held-merge rate, CI first-pass rate, mean
 * cost, mean wall, the recorded empty-finish rate and the count of
 * holds whose recorded lane joined — the per-wall outcome verdict
 * the per-job `provider_wall_*=` labels, the weight fold's
 * per-group trigger tallies, the unknown-cohort wall counts and the
 * backoff backlogs' recurrence items alone could not answer, folded
 * by foldProviderWallOutcomes over the whole retained window. The
 * report's `defers` block rolls the fleet's recorded keep-queued
 * launch verdict up per recorded reason — jobs, the count whose row
 * recorded a covering job, resolved, held and reverted merges, the
 * held-merge rate, CI first-pass rate, mean cost, mean wall and the
 * recorded empty-finish rate — the hold-precision verdict the
 * per-job `deferred=`/`defer_reason=`/`defer_repeat_of=` labels, the
 * precheck-park and ready-skip backlogs' unjoined recurrence items
 * and the weight fold's unknown-cohort diagnostic cannot show,
 * folded by foldDeferOutcomes over the whole retained window. The
 * report's `usage_gaps` block rolls the finish row's recorded
 * `usage_missing` capture-gap label up per reason — jobs, the count
 * still carrying recorded usage evidence beside the standing label,
 * resolved, held and reverted merges, the held-merge rate, CI
 * first-pass rate, mean cost, mean wall and the recorded
 * empty-finish rate — the capture-gap outcome verdict the per-job
 * `usage_missing` field, the weight fold's usage coverage tallies
 * and the usage-gap backlog's outcome-free recurrence items cannot
 * show, folded by foldUsageGapOutcomes over the whole retained
 * window.
 * The report's `skip_declines` block rolls the skip gate's standing
 * recorded launch decline up per decline key — jobs, resolved,
 * held and reverted merges, the held-merge rate, CI first-pass
 * rate, mean cost, mean wall and the recorded empty-finish rate —
 * the decline-precision verdict the per-job
 * `skipped=`/`skip_reason=`/`skip_code=` labels, the jobs-skipped
 * per-job table, the empty-gate backlog's unjoined counts and the
 * weight fold's unknown-cohort diagnostic cannot show, folded by
 * foldSkipDeclineOutcomes over the whole retained window.
 * The report's `noops` block rolls the fleet's recorded terminal
 * no-op verdict up per recorded reason — jobs, the count whose row
 * recorded a covering job, resolved, held and reverted merges, the
 * held-merge rate, CI first-pass rate, mean cost, mean wall and the
 * recorded empty-finish rate — the verdict-precision verdict the
 * per-job `noop=`/`noop_reason=`/`noop_repeat_of=` labels, the
 * `covers` block's cover-side join (which sees only the verdicts
 * that recorded a covering job), the weight fold's unknown-cohort
 * diagnostic and the summary `noop=` count cannot show, folded by
 * foldNoopOutcomes over the whole retained window.
 * The report's `task_outcomes` block rolls the batch member's
 * recorded end-of-session word up per word — jobs, resolved, held
 * and reverted merges, the held-merge rate, CI first-pass rate,
 * mean cost, mean wall and the recorded empty-finish rate — the
 * per-word conversion verdict the per-job `task_outcome=` label,
 * the `areas` block's nested word counts, the batch-cohort
 * comparison's per-cohort word tallies and batcher.tune's
 * done+skipped shrink bar alone could not answer, folded by
 * foldTaskOutcomeOutcomes over the whole retained window.
 * The report's `hint_blocks` block rolls the dispatch claim's recorded
 * lane-hint blocking codes up per distinct code — jobs, the count
 * whose claim also recorded the blocked lane, resolved, held and
 * reverted merges, the held-merge rate, CI first-pass rate, mean
 * cost, mean wall and the recorded empty-finish rate — the
 * clause-level verdict the per-job `lane_hint_blocked_by=` label,
 * the weight fold's per-group `lane_blocked_*` diagnostics and code
 * tallies and the route-journal backlog's hunt text cannot show,
 * folded by foldHintBlockOutcomes over the whole retained window.
 * The report's `recoveries` block rolls the fleet's recorded
 * claude-recovery spawn links up per recorded cause — the
 * respawned `-CR1` children's jobs, resolved, held and reverted
 * merges, the held-merge rate, CI first-pass rate, mean cost,
 * mean wall, the recorded empty-finish rate (`unlabeled` when the
 * link recorded no usable reason) and the parent side — the
 * distinct recorded parents that resolved inside the same window
 * and their own standing merge verdicts — the respawn-yield and
 * respawn-precision verdict the per-job `recovery_*`/
 * `spawned_recovery_*` labels, the weight fold's per-group
 * recovery diagnostics and the claude-recovery backlog's unjoined
 * spawn counts alone could not answer, folded by
 * foldRecoveryOutcomes over the whole retained window.
 * The report's `nodes` block rolls the node runner's recorded
 * execution verdicts up per recorded node — jobs, the
 * succeeded/fenced/failed verdict counts that partition them,
 * resolved, held and reverted merges, the held-merge rate, CI
 * first-pass rate, mean cost, mean wall, the recorded empty-finish
 * rate and the count whose runner row also recorded a pack — the
 * per-machine verdict the per-job `node_*=` labels, the weight
 * fold's per-group `node_verdicts` evidence and unknown-cohort
 * `unknown_node_*` diagnostics cannot show, folded by
 * foldNodeOutcomes over the whole retained window.
 * The report's `diff_sizes` block rolls the finish row's recorded
 * diff measurement up per size band — the additions-plus-deletions
 * `diff_lines` total on the fold's fixed ladder (`lines_0`,
 * `lines_1_99`, `lines_100_499`, `lines_500_1999`,
 * `lines_2000_plus`) plus `unmeasured` for probes that recorded the
 * file count while the line total stayed null — jobs, resolved,
 * held and reverted merges, the held-merge rate, CI first-pass
 * rate, mean cost, mean wall, the recorded empty-finish rate and
 * the mean recorded file count — the dose-response verdict the
 * weight fold's per-group `diff_*_mean` evidence, the outside-PR
 * backlogs' reverted-merge means and the tier scope-budget
 * constants alone could not answer, folded by foldDiffSizeOutcomes
 * over the whole retained window.
 * The report's `cross_reviews` block rolls the standing pull
 * request's newest recorded cross-model review verdict up per
 * verdict — jobs, resolved, held and reverted merges, the
 * held-merge rate, CI first-pass rate, mean cost, mean wall, the
 * recorded empty-finish rate and the count whose review record
 * carried a parseable `at` — the review-quality verdict the
 * per-job `cross_review=` label, the weight fold's per-group
 * verdict counts and unknown-cohort `unknown_cross_review_*`
 * diagnostics cannot show, folded by foldCrossReviewOutcomes over
 * the whole retained window.
 * The report's `cross_review_reasons` block rolls the standing
 * pull request's newest recorded cross-model review verdict and its
 * recorded reason codes up per distinct (verdict, code) pair —
 * jobs, resolved, held and reverted merges, the held-merge rate,
 * CI first-pass rate, mean cost, mean wall, the recorded
 * empty-finish rate and the count whose review record carried a
 * parseable `at` — the review-why verdict the per-verdict
 * `cross_reviews` block, the weight fold's per-group verdict
 * counts and the xreview backlog's outcome-free recurrence items
 * cannot show: which recorded reason codes precede held merges
 * and first-pass CI and which precede work that never resolves or
 * still finishes empty, folded by foldCrossReviewReasonOutcomes
 * over the whole retained window.
 * The report's `market_reasons` block rolls the work market's
 * recorded route_decision reason codes up per distinct code —
 * jobs, the count whose standing decision also recorded a chosen
 * lane, resolved, held and reverted merges, the held-merge rate,
 * CI first-pass rate, mean cost, mean wall and the recorded
 * empty-finish rate — the decision-code verdict the per-job
 * `market_reasons=[...]` label, the weight fold's unknown-cohort
 * `unknown_market_reasons` diagnostic and the market-ranking
 * backlog's unjoined recurrence items cannot show: which recorded
 * routing causes — a honored hint, a capacity pick, an override
 * cause, a hysteresis hold or an unrouted verdict — precede held
 * merges and first-pass CI, which precede work that never resolves
 * or still finishes empty, and whether a capacity-driven or
 * hysteresis-held routing yields the same as a hint-honored one,
 * folded by foldMarketReasonOutcomes over the whole retained
 * window.
 * The report's `market_moves` block rolls the work market's
 * recorded routing decisions up per (market_preferred →
 * market_lane) pair — jobs, resolved, held and reverted merges,
 * the held-merge rate, CI first-pass rate, mean cost, mean wall,
 * the recorded empty-finish rate, the count whose decision also
 * recorded an override reason, and the decision-vs-launch
 * fidelity counts (`landed` on the chosen lane, `diverged` onto a
 * different recorded lane, `ran_anyway` when the market routed
 * nowhere and the job still ran) — the move-outcome verdict the
 * per-job `market_*=` labels, the weight fold's reason-code
 * diagnostics and the unfed report's outcome-free pair counts
 * cannot show: which recorded moves precede held merges and
 * first-pass CI, which precede work that never resolves or still
 * finishes empty, and how often the fleet runs a job the market
 * routed nowhere, folded by foldMarketMoveOutcomes over the whole
 * retained window.
 * The report's `market_rejected` block rolls the work market's
 * recorded per-lane rejections up per (rejected lane, reason
 * code) pair — jobs, the count whose standing decision also
 * recorded a chosen lane, resolved, held and reverted merges,
 * the held-merge rate, CI first-pass rate, mean cost, mean wall
 * and the recorded empty-finish rate — the refusal-surface
 * verdict the per-job `market_rejected=[lane:code+code;...]`
 * label, the market_moves block's chosen-side pairs, the
 * market_reasons block's decision-level codes, the hint_blocks
 * block's preferred-lane claim-side codes and the unfed report's
 * outcome-free per-lane blocking counts cannot show: which lanes
 * the market refused, for which recorded causes
 * (`quota_exhausted`, `saturated`, `provider_backoff`, `held`,
 * the `hysteresis_*` holds, `lower_rank` and kin), and whether
 * refused-but-routed jobs merge and pass CI at the same rate
 * route-nowhere cohorts do, folded by foldMarketRejectedOutcomes
 * over the whole retained window.
 * The report's `market_views` block rolls the work market's
 * recorded per-lane view at decision time up per (signal, band)
 * pair — the `ranking_inputs` snapshot each route_decision row
 * carried for the lane that actually ran the job, joined as
 * `market_view`: yield_rate, empty_rate and the derived
 * running/target utilization on fixed ladders, latency_s on the
 * fleet's canonical seconds ladder, the derived advisory-target
 * utilization on the same ladder, the derived deadline lead on its
 * own quota-window ladder and the recorded spend-down
 * projected-unused percentage on a quartile ladder, and
 * cost_class/posture as the recorded bounded labels — jobs,
 * resolved, held and reverted merges, the held-merge rate, CI
 * first-pass rate, mean cost, mean
 * wall, the recorded empty-finish rate, the count of recorded
 * figures for the signal and the exact in-band mean of that
 * figure — the market-calibration verdict the per-job
 * `market_view=` label, the market_moves block's chosen-side
 * pairs, the market_rejected block's refusal surface, the unfed
 * report's outcome-free per-lane blocking/utilization counts and
 * the market-ranking backlog's recurrence items cannot show:
 * whether the lane-quality and capacity readings the market
 * sorted on at decision time predict the realized merge, CI and
 * empty outcomes of the jobs that lane ran, folded by
 * foldMarketViewOutcomes over the whole retained window.
 * The report's `merge_signals` block rolls the merge queue's recorded
 * per-PR signals up per signal kind — blocked, conflict, check_observed,
 * check_failed, required_check_failed, checks_passed, retried,
 * retry_failed, recut, auto_merge_enabled and auto_merge_disabled, the
 * counted dimensions of the joined `merge_queue` record — jobs, the
 * summed recorded instances of the kind (`observations`), resolved,
 * held and reverted merges, the held-merge rate, CI first-pass rate,
 * mean cost, mean wall and the recorded empty-finish rate — the
 * queue-friction verdict the per-job `merge_queue=` label, the weight
 * fold's per-group `merge_queue_*_known` evidence and unknown-cohort
 * `unknown_merge_queue_*` diagnostics and the merge-latency readers'
 * per-PR delay scores cannot show: which recorded queue signals —
 * including friction recorded without any `blocked` row — precede held
 * merges, first-pass CI, reverts and still-empty finishes, folded by
 * foldMergeSignalOutcomes over the whole retained window.
 * The report's `wall_times` block rolls the finish row's recorded
 * run wall time up per duration band — the `wall_s` seconds
 * dispatchd's finish receipts stamp, banded on the fold's fixed
 * ladder (`secs_0_59` through `secs_7200_plus`, edges grounded in
 * the dispatcher's 300-second floor and two-hour default reap cap)
 * — jobs, resolved, held and reverted merges, the held-merge rate,
 * CI first-pass rate, mean cost, mean wall and the recorded
 * empty-finish rate — the time dose-response verdict the per-job
 * `wall_s=` label, every sibling tally's `wall_s_mean` and the
 * tier scope-budget constants (files and lines, never minutes)
 * alone could not answer, folded by foldWallTimeOutcomes over the
 * whole retained window.
 * The report's `passk_bands` block rolls the advisory pass^k score
 * the outcome fold joined from the standing eval.lane-scores.v1
 * projection up per score band — the pair's passPowK on the fold's
 * fixed ladder (`score_0` the recorded floor of zero trial passes,
 * then `score_0_0_25`, `score_0_25_0_50`, `score_0_50_0_75` and
 * `score_0_75_1_00` quartiles of the producer's [0, 1] range) —
 * jobs, the count of distinct recorded (lane, model) pairs the
 * cell's scores were looked up under, resolved, held and reverted
 * merges, the held-merge rate, CI first-pass rate, mean cost, mean
 * wall, the recorded empty-finish rate and the mean recorded score
 * inside the band — the eval-calibration verdict the per-job
 * `passk=` label, the weight fold's per-group `passk_mean` evidence
 * and lane-rank's advisory `evalScore` cannot show: whether the
 * eval score the router already surfaces actually precedes held
 * merges and first-pass CI in production, or reads as noise, folded
 * by foldPasskOutcomes over the whole retained window.
 * The report's `launch_postures` block rolls the dispatching host's
 * recorded memory posture at the job's last launch up per (signal,
 * band) — the `mem_free_pct`/`swap_gb` pair dispatchd's `launch`
 * receipts stamp from `mem()` and the outcome fold keeps newest-
 * launch-wins as `launch_mem_free_pct`/`launch_swap_gb`, banded on
 * the fold's fixed ladders (the [0, 100] free percentage in
 * headroom-first `pct_80_100` … `pct_0_20` quintiles, the
 * non-negative swap figure in low-debt-first `gb_0_1` …
 * `gb_64_plus` steps) — jobs, resolved, held and reverted merges,
 * the held-merge rate, CI first-pass rate, mean cost, mean wall,
 * the recorded empty-finish rate and the exact in-band mean of the
 * signal's own figure — the launch-pressure dose-response verdict
 * the pair's absence from every per-job line, the weight fold's
 * unread fields and the admission gate's per-tick
 * memory-pressure/swap-growth thresholds (which act with no outcome
 * evidence behind them) cannot show: whether jobs launched while
 * the host was memory-pressured or carrying swap debt merge, pass
 * CI first time and finish cheap and fast at the same rate jobs
 * launched into headroom had. The posture is host-level and
 * tick-correlated — every launch in a tick shares that tick's
 * reading — and describes the dispatching host, not the executor:
 * off-host lanes and batched members join no cell. Cells present
 * signal by signal, each ladder calm to pressured, capped at
 * LAUNCH_POSTURE_OUTCOMES_MAX_CELLS, folded by
 * foldLaunchPostureOutcomes over the whole retained window.
 * The report's `pool_throttles` block rolls the fleet's recorded
 * slot-throttle detections up per recorded kind — the `pool`
 * receipt's `kind` inside the producer's closed CLS vocabulary
 * (`credits_exhausted`, `usage_limit`, `model_capacity`,
 * `rate_limit`) the outcome fold keeps newest-detection-wins as
 * `pool_kind`, plus the detection-time host readings
 * `pool_mem_free_pct`/`pool_swap_gb` — jobs, resolved, held and
 * reverted merges, the held-merge rate, CI first-pass rate, mean
 * cost, mean wall, the recorded empty-finish rate and the exact
 * mean of each recorded posture figure over its own coverage —
 * the per-class outcome verdict the per-job `pool_*=` labels, the
 * weight fold's per-group `pool_kinds` diagnostics and
 * unknown-cohort `unknown_pool_kinds` census, the sibling
 * `provider_walls` block's confirmed-hold verdicts and the
 * launch-posture block's dispatch-time bands cannot show:
 * whether scan-time throttle detections precede held merges and
 * first-pass CI at the same rate clean jobs do, and whether the
 * classes fired under host memory pressure or calm. A detection
 * is scan-time evidence, not a terminal verdict — a job that
 * recovered and merged still tallies — and the posture describes
 * the dispatching host at detection time, tick-correlated like
 * the launch readings. Cells sort by jobs descending then kind,
 * capped at POOL_THROTTLE_OUTCOMES_MAX_CELLS, folded by
 * foldPoolThrottleOutcomes over the whole retained window.
 * The report's `launch_costs` block rolls the fleet's recorded
 * first-minute launch resource probe up per (signal, band) — the
 * standing launch-cost.jsonl row's three figures
 * `launch_peak_processes`/`launch_mean_cpu_pct`/
 * `launch_peak_cpu_pct` banded on fixed ladders running calm to
 * the feed's own storm bounds (>=100 session processes, >=800%
 * of one core) — jobs, resolved, held and reverted merges, the
 * held-merge rate, CI first-pass rate, mean cost, mean wall, the
 * recorded empty-finish rate, the exact in-band mean of the
 * signal's own figure and the measured/partial coverage split —
 * the per-band outcome verdict the per-job `launch_cost_*`/
 * `launch_*` labels, the weight fold's per-group figure-mean
 * diagnostics, the launch-cost backlog feed's coverage/storm
 * items and the launch-posture block's host-level dispatch-time
 * bands cannot show: whether launches whose first minute ran
 * process or CPU storms merge, pass CI first time and finish
 * cheap and fast at the same rate launches whose first minute
 * stayed calm did. The probe covers only the first minute of
 * the standing attempt and a partial row's peaks are lower
 * bounds, so the coverage split rides every cell. Cells present
 * signal by signal, each ladder calm to pressured, capped at
 * LAUNCH_COST_OUTCOMES_MAX_CELLS, folded by
 * foldLaunchCostOutcomes over the whole retained window.
 * The report's `review_loads` block rolls the standing pull
 * request's newest recorded Devin review-gate observation up per
 * (state, findings-cohort) cell — `refused` (the gate declined;
 * its contract never fetches findings, band `not_fetched`),
 * `triggered` with a recorded zero item count (`clean`),
 * `triggered` with a recorded count of one or more (`findings`)
 * and `triggered` with the failed fetch (`unknown`, findingsCount
 * null) — jobs, resolved, held and reverted merges, the
 * held-merge rate, CI first-pass rate, mean cost, mean wall, the
 * recorded empty-finish rate and the exact mean recorded
 * devin-bot item count over its own coverage — the review-load
 * verdict the per-job `review_load=` label, the devin signals
 * report's outcome-free journal rollup, the weight fold's per-group
 * review_load evidence and the sibling cross_reviews block's
 * verdict tally cannot show: whether a PR whose newest gate
 * observation fired clean merges and passes CI at the same rate
 * one whose observation drew recorded findings does, and how the
 * refused and fetch-failed cohorts yield. The observation is the
 * standing PR's newest at-or-before the merge verdict, so the
 * cells are cohorts of realized outcomes, never a causal claim —
 * and a refused row never splits by its unrecorded DevinPrReviewReason.
 * Cells sort by jobs descending then state then band, capped at
 * REVIEW_LOAD_OUTCOMES_MAX_CELLS, folded by foldReviewLoadOutcomes
 * over the whole retained window.
 * The report's `costs` block rolls the recorded per-job cost
 * figures up per (signal, band) — the outcome's standing
 * `cost_usd`/`tokens_total`/`acus`/`pool_pct_used` in their own
 * units, never summed — banded on each signal's fixed
 * roughly-quadrupling ladder (usd/tok/acu/pct bands running
 * cheap to steep) into jobs, resolved, held and reverted
 * merges, the held-merge rate, CI first-pass rate, mean cost,
 * mean wall, the recorded empty-finish rate, the exact in-band
 * mean of the signal's own figure and the unit's own coverage
 * — the per-band outcome verdict the per-job cost labels, the
 * weight fold's per-group figure-mean diagnostics and every
 * sibling block's cost_usd_mean dependent measure cannot show:
 * whether expensive, token-heavy, ACU-burning or
 * pool-draining jobs merge, pass CI first time and finish
 * cheap and fast at the same rate cheap ones did, and which
 * recorded unit's bands separate held merges from reverted
 * ones. Cells present signal by signal in the fields'
 * declaration order, each ladder cheap to steep, capped at
 * COST_OUTCOMES_MAX_CELLS, folded by foldCostOutcomes over the
 * whole retained window.
 * The report's `token_mix` block rolls the finish row's recorded
 * token breakdown up per recorded lane — jobs, resolved, held
 * and reverted merges, the held-merge rate, CI first-pass rate,
 * mean cost, mean wall, the recorded empty-finish rate, the mean
 * recorded `tokens_total` and, over the outcomes carrying a
 * complete breakdown against a positive total, the mean shares
 * of fresh input, cache reads, cache writes and output — the
 * per-lane composition verdict the per-job `tokens_total=`
 * label, the `costs` block's tok_* volume bands and the weight
 * fold's per-(work_class, lane) group evidence cannot show the
 * per-lane rollup: which
 * executors' token figures are cache-dominated and which burn
 * fresh context, the effective-cost dimension the total alone
 * cannot carry, folded by foldTokenMixOutcomes over the whole
 * retained window.
 * The report's `covers` block rolls the fleet's recorded
 * covering-job links up per (kind, reason) — the keep-queued
 * hold's `defer_repeat_of` and the terminal no-op's
 * `noop_repeat_of` — links, the self-link count (`active-attempt`
 * defers name the job itself), the distinct non-self covers cited,
 * how many resolved inside the window versus aged out, and the
 * known covers' standing merge verdicts — open, closed
 * unmerged, held and reverted — with the held-merge rate — the
 * dedupe-precision verdict the per-job `defer_repeat_of=`/
 * `noop_repeat_of=` labels, the `defers` block's coverage count
 * and the weight fold's unknown-cohort diagnostics cannot show:
 * which recorded hold and no-op reasons cite covers that landed,
 * which cite covers that closed unmerged or came back reverted,
 * folded by foldCoverOutcomes over the whole retained window.
 * The report's `attempt_identities` block rolls the fleet's
 * recorded attempt identities up per identity value — the
 * claim rows' `task_hash` (normalized task text, stable across
 * re-cuts and re-routes), `prompt_hash` (whole prompt bytes) and
 * `rebase_hash` (the rebase request's retry-cap key) — restricted
 * to identities carried by at least two outcomes: the repeat
 * cohort's size, the distinct lanes and base commits its members
 * span, the members' standing merge verdicts with the held-merge
 * rate and the count of distinct realized verdict classes
 * (converged versus diverged), the recorded CI/cost/wall/empty
 * coverage, and how many members' standing verdicts are the
 * dedupe machinery's own catches — keep-queued holds, terminal
 * no-ops and skip-gate declines — the duplicate-work verdict the
 * per-job identity fields (recorded but never displayed) and the
 * cover/defer/skip verdict tallies cannot show: which recorded
 * task, prompt and rebase identities ran more than once and
 * whether the repeats converged, folded by
 * foldAttemptIdentityOutcomes over the whole retained window.
 * The report's `handoffs` block rolls the fleet's recorded
 * session-handoff advisories up per recorded (trigger, lane,
 * target) triple — dispatchd's `session_handoff_advisory` receipts
 * (`session-failover.v1`, the contrib/mac/session_handoff.py
 * producer mirrored in the fold): `rate-limit` for a finished run
 * whose log tail matched a usage-limit pattern and produced no
 * work (the jobs.jsonl receipt naming the lane whose run died,
 * target always null) and `quota-exhausted` for a waiting job
 * whose lane measured zero quota (the work-market.jsonl receipt
 * re-recorded each tick, carrying the market's chosen_lane as
 * target) — jobs, resolved, held and reverted merges, the
 * held-merge rate, CI first-pass rate, mean cost, mean wall, the
 * recorded empty-finish rate and the advisory-target fidelity
 * counts (`landed` on the recorded target, `diverged` onto a
 * different recorded lane — both zero when the advisory recorded
 * no target) — the per-advisory outcome verdict the per-job
 * `handoff_*=` labels, the weight fold's per-group
 * `handoff_known`/`handoff_triggers` diagnostics and
 * unknown-cohort `unknown_handoffs` census, the session-failover
 * backlog's unjoined recurrence items and the sibling
 * `provider_walls` block's confirmed-hold verdicts cannot show:
 * which recorded handoffs precede held merges and first-pass CI,
 * which precede work that never resolves or still finishes empty,
 * and whether the market's recorded reroute targets are where
 * advised jobs actually ran. Cells key on the recorded triple
 * verbatim with null halves included, sort by jobs descending
 * then trigger then lane then target, capped at
 * HANDOFF_OUTCOMES_MAX_CELLS, folded by foldHandoffOutcomes over
 * the whole retained window.
 * The report's `failure_classes` block rolls the job's standing
 * recorded failure classification up per class — the finish
 * row's `failure_class`/`failure_reason`/`pool_error` label or a
 * `launch_failed` give_up row's `reason`, whichever recognized
 * row stood newest — into jobs, resolved, held and reverted
 * merges, the held-merge rate, CI first-pass rate, mean cost,
 * mean wall and the recorded empty-finish rate — the
 * transient-versus-terminal verdict the per-job `failure_class=`
 * label, the `launch_failures` block's launch-receipt view and
 * the weight fold's unknown-cohort `unknown_failure_classes`
 * diagnostic cannot show: which recorded failure causes precede
 * held merges and first-pass CI and which precede work that
 * never resolves, folded by foldFailureClassOutcomes over the
 * whole retained window.
 * The report's `empty_classes` block rolls the finish row's
 * recorded empty-diff classification up per class — dispatchd's
 * `classify_empty` verdict the outcome fold keeps newest-recognized-
 * wins as `empty_class`: `no_diff` (a clean exit that produced
 * nothing publishable), `error` (a nonzero exit or a classified
 * pool error — the lane-penalizing infrastructure share the
 * dispatcher's own `empty_error_rate` rollup counts) and
 * `unknown` (no exit status recorded — a possible capture gap) —
 * jobs, resolved, held and reverted merges, the held-merge rate,
 * CI first-pass rate, mean cost, mean wall and the recorded
 * empty-finish rate — the classifier verdict the per-job
 * `empty_class=` label, the weight fold's unknown-cohort
 * `unknown_empty_classes` diagnostic, the sibling `empty_tags`
 * block's post-hoc WHY tag and the dispatcher's per-lane 24h
 * rollup cannot show joined to realized outcomes: which recorded
 * empty classes precede held merges and first-pass CI, which
 * precede work that never resolves or still finishes empty, and
 * whether the `error` share actually carries worse outcomes than
 * the healthy `no_diff` no-ops or hides inside the `unknown`
 * capture gaps. The classification is episode evidence — it
 * stays recorded after a later attempt produces a diff or
 * merges — so a cell's merge_rate is the classified-episode
 * cohort's realized yield, correlation never a causal claim.
 * Cells sort by jobs descending then class, capped at
 * EMPTY_CLASS_OUTCOMES_MAX_CELLS, folded by
 * foldEmptyClassOutcomes over the whole retained window.
 * The report's `sublanes` block is the same rollup for the
 * dispatch-stamped sublane label: dispatchd's metric() writes
 * `sublane` on jobs.jsonl rows whose lane is `claude` and whose
 * `.base.meta` declares `SUBLANE claude:fable` — the Fable
 * orchestrator's broker-share planning resource — and the
 * outcome fold keeps the newest recognized value in the bounded
 * mixed-case identifier shape `ab`/`arm` share. One tally per
 * recorded word — jobs, resolved, held and reverted merges, the
 * held-merge rate, CI first-pass rate, mean cost, mean wall and
 * the recorded empty-finish rate — the broker-share cohort's
 * realized yield no other surface shows: the per-job
 * `sublane=` label answers one job at a time, lane-auto-score
 * deliberately excludes every sublane row from its model cells
 * (a broker-share pick's `model` is the lane's launch label,
 * not the model that ran), and the per-lane tallies cannot
 * separate the recorded share from the lane's catalog-model
 * work — so which recorded sublane shares precede held merges
 * and first-pass CI at what cost and wall, and which precede
 * work that never resolves or still finishes empty, had no
 * aggregate answer. The cohort is episode evidence — a job
 * whose sublane label was stamped on one attempt still tallies
 * after a later unlabeled attempt resolves it — so merge_rate
 * is the recorded-sublane cohort's realized yield, correlation
 * never a causal claim. Cells sort by jobs descending then
 * sublane, capped at SUBLANE_OUTCOMES_MAX_CELLS, folded by
 * foldSublaneOutcomes over the whole retained window.
 * The report's `exit_codes` block is the same rollup for the
 * finish row's recorded run exit status:
 * `foldExitCodeOutcomes` (`src/core/router/exit-code-outcomes.ts`)
 * tallies every retained-window outcome per recorded exit class —
 * an outcome joins the cell its standing `exit_code` derives under
 * the fold's closed four-word vocabulary (`zero` the recorded
 * clean exit, `timeout` the recorded 124 max-runtime kill verdict,
 * `signal` a recorded negative value or shell 128+n status, and
 * `nonzero` every other recorded nonzero status) — reporting jobs,
 * resolved, held and reverted merges, the held-merge rate, CI
 * first-pass rate, mean `cost_usd` and mean `wall_s` figures and
 * the recorded empty-finish verdict, each rate over its own stated
 * denominator. This is the run-status dose verdict no other surface
 * shows: `empty_class`/`failure_reason` populate only for
 * empty-diff finishes and `failure_class` only for the devin pool,
 * so on the finishes that produced publishable work the raw exit
 * status is the only recorded run verdict, and the fleet's two
 * recorded abnormal endings — the 124 timeout kill and signal
 * deaths — had no aggregate at all: the per-job `exit_code=` label,
 * the weight fold's unknown-cohort `unknown_nonzero_exit` count,
 * session-lifecycle's abandoned mapping and the lane-empty-causes
 * rollup cannot show whether timeout-killed, signal-killed and
 * error-exit runs still reach their merge, CI, cost and wall
 * evidence through the paths that produce it. Outcomes whose
 * standing exit status stayed null join no cell — the untallied
 * remainder is the no-recorded-exit cohort, never guessed onto a
 * class. Cells sort by jobs descending then class, capped at
 * EXIT_CODE_OUTCOMES_MAX_CELLS; the block covers the whole
 * retained window, not just the `--limit` page, and stays empty
 * when no retained outcome recorded an exit status.
 * folded by foldDeferOutcomes over the whole retained window. The
 * report's `merge_queue_reasons` block rolls the merge queue's
 * recorded per-PR blocker reasons up per reason — jobs, resolved,
 * held and reverted merges, the held-merge rate, CI first-pass
 * rate, mean cost, mean wall, the recorded empty-finish rate and
 * the count of blocked PRs that also recorded conflict,
 * check-failure, retry or recut friction — the queue-friction
 * verdict the per-job `merge_queue=` label, the weight fold's
 * per-group merge_queue_blocked_reasons diagnostic and the
 * merge-wait/merge-latency readers' unjoined counts alone could not
 * answer, folded by foldMergeQueueReasonOutcomes over the whole
 * retained window.
 * The report's `usage_provenance` block is the same rollup for the
 * finish row's recorded usage provenance labels: one tally per
 * recorded (kind, label) — `source` for a `usage_source` measurement
 * path (`devin-sessions-db`, `claude-result-json`, `tokens-line`),
 * `missing` for a `usage_missing` capture-gap reason — reporting
 * jobs, the `tokens_known` capture-success count (members with a
 * recorded `tokens_total`), resolved, held and reverted merges, the
 * held-merge rate, CI first-pass rate, mean cost, mean wall and the
 * recorded empty-finish rate — the capture-completeness verdict the
 * weight fold's `usage_missing`/`usage_sources` top-label
 * diagnostics and the token-mix/cost blocks' measured figures
 * cannot show joined to realized outcomes: which recorded
 * provenance labels precede held merges and first-pass CI, which
 * precede work that never resolves or still finishes empty, and
 * whether a `missing` cohort still recorded a token total through
 * another attempt or the Devin lane's tokens-line fallback. An
 * outcome carrying both labels joins one cell of each kind, like
 * the cost fold's per-signal bands. Cells sort by jobs descending,
 * then kind (`missing` before `source`), then label, capped at
 * USAGE_PROVENANCE_OUTCOMES_MAX_CELLS, folded by
 * foldUsageProvenanceOutcomes over the whole retained window.
 * The report's `empty_verdicts` block rolls the fleet's recorded
 * finish productivity verdict up per verdict — `empty` for a
 * finish row that recorded no publishable diff, `produced` for
 * one that recorded a diff — jobs, resolved, held and reverted
 * merges, the held-merge rate, CI first-pass rate, mean cost,
 * mean wall and the recorded diff-size means — the
 * cohort-level realized-yield split the per-job `empty=` label,
 * every per-group tally's `empty_rate` figure (each answers "of
 * THIS group's jobs, how many finished empty" inside its own
 * cell), the empty_class/empty_tag cause folds and `phm fleet
 * empties`' cause grouping cannot show: of the jobs whose
 * finish recorded a diff versus those whose finish recorded
 * none, what did each cohort realize. Merge and outcome
 * evidence lands independently of the finish verdict, so a
 * cell's merge_rate is the recorded cohort's realized yield,
 * correlation never a causal claim; an outcome whose finish
 * rows never recorded `empty` joins no cell. Cells sort by
 * jobs descending then verdict, capped at
 * EMPTY_VERDICT_OUTCOMES_MAX_CELLS, folded by foldEmptyVerdicts
 * over the whole retained window.
 * RQ-BATCH-* session rows are infrastructure evidence counted in
 * session_rows, never outcomes. Never writes; a missing ledger reports
 * `missing`, an unreadable or non-file one exits 1. Each read retains the
 * newest bounded tail of its ledger, so an oversized ledger reports
 * `truncated: true` (jobs), `spend_truncated: true` (spend),
 * `market_truncated: true` (market), `empty_tag_truncated: true`
 * (empty tags), `merge_events_truncated: true` (merge events),
 * `reward_truncated: true` (reward signals),
 * `launch_cost_truncated: true` (launch cost),
 * `cross_review_truncated: true` (cross-review) or
 * `review_signal_truncated: true` (review signals) —
 * coverage of the retained window, not a refusal.
 */
import { isAbsolute } from 'node:path';

import {
  readRouterOutcomes,
  type MarketViewEvidence,
  type RouterOutcome,
  type RouterOutcomeRead,
} from '../core/router/outcomes.js';
import {
  foldExperimentArms,
  type ExperimentArmTally,
} from '../core/router/experiment-arms.js';
import {
  foldModelOutcomes,
  type ModelOutcomeTally,
} from '../core/router/model-outcomes.js';
import {
  foldLaneOutcomes,
  type LaneOutcomeTally,
} from '../core/router/lane-outcomes.js';
import {
  foldTierOutcomes,
  type TierOutcomeTally,
} from '../core/router/tier-outcomes.js';
import {
  foldRepoOutcomes,
  type RepoOutcomeTally,
} from '../core/router/repo-outcomes.js';
import {
  foldWorkClassOutcomes,
  type WorkClassOutcomeTally,
} from '../core/router/work-class-outcomes.js';
import {
  foldPublishOutcomes,
  type PublishOutcomeTally,
} from '../core/router/publish-outcomes.js';
import {
  foldBatchSizeOutcomes,
  type BatchSizeOutcomeTally,
} from '../core/router/batch-size-outcomes.js';
import {
  foldLaunchFailureOutcomes,
  type LaunchFailureOutcomeTally,
} from '../core/router/launch-failure-outcomes.js';
import {
  foldBatchAreaOutcomes,
  type BatchAreaOutcomeTally,
} from '../core/router/batch-area-outcomes.js';
import {
  foldEmptyTagOutcomes,
  type EmptyTagOutcomeTally,
} from '../core/router/empty-tag-outcomes.js';
import {
  foldProviderWallOutcomes,
  type ProviderWallOutcomeTally,
} from '../core/router/provider-wall-outcomes.js';
import {
  foldDeferOutcomes,
  type DeferOutcomeTally,
} from '../core/router/defer-outcomes.js';
import {
  foldSkipDeclineOutcomes,
  type SkipDeclineOutcomeTally,
} from '../core/router/skip-decline-outcomes.js';
import {
  foldNoopOutcomes,
  type NoopOutcomeTally,
} from '../core/router/noop-outcomes.js';
import {
  foldTaskOutcomeOutcomes,
  type TaskOutcomeTally,
} from '../core/router/task-outcome-outcomes.js';
import {
  foldHintBlockOutcomes,
  type HintBlockOutcomeTally,
} from '../core/router/hint-block-outcomes.js';
import {
  foldRecoveryOutcomes,
  type RecoveryOutcomeTally,
} from '../core/router/recovery-outcomes.js';
import {
  foldNodeOutcomes,
  type NodeOutcomeTally,
} from '../core/router/node-outcomes.js';
import {
  foldSessionPoolOutcomes,
  type SessionPoolOutcomeTally,
} from '../core/router/session-pool-outcomes.js';
import {
  foldDiffSizeOutcomes,
  type DiffSizeOutcomeTally,
} from '../core/router/diff-size-outcomes.js';
import {
  foldCrossReviewOutcomes,
  type CrossReviewOutcomeTally,
} from '../core/router/cross-review-outcomes.js';
import {
  foldCrossReviewReasonOutcomes,
  type CrossReviewReasonOutcomeTally,
} from '../core/router/cross-review-reason-outcomes.js';
import {
  foldMarketReasonOutcomes,
  type MarketReasonOutcomeTally,
} from '../core/router/market-reason-outcomes.js';
import {
  foldMarketMoveOutcomes,
  type MarketMoveOutcomeTally,
} from '../core/router/market-move-outcomes.js';
import {
  foldMarketRejectedOutcomes,
  type MarketRejectedOutcomeTally,
} from '../core/router/market-reject-outcomes.js';
import {
  foldMergeSignalOutcomes,
  type MergeSignalOutcomeTally,
} from '../core/router/merge-signal-outcomes.js';
import {
  foldWallTimeOutcomes,
  type WallTimeOutcomeTally,
} from '../core/router/wall-time-outcomes.js';
import {
  foldPasskOutcomes,
  type PasskOutcomeTally,
} from '../core/router/passk-outcomes.js';
import {
  foldPhaseTimesOutcomes,
  type PhaseTimeOutcomeTally,
} from '../core/router/phase-times-outcomes.js';
import {
  foldLaunchPostureOutcomes,
  type LaunchPostureOutcomeTally,
} from '../core/router/launch-posture-outcomes.js';
import {
  foldPoolThrottleOutcomes,
  type PoolThrottleOutcomeTally,
} from '../core/router/pool-throttle-outcomes.js';
import {
  foldLaunchCostOutcomes,
  type LaunchCostOutcomeTally,
} from '../core/router/launch-cost-outcomes.js';
import {
  foldReviewLoadOutcomes,
  type ReviewLoadOutcomeTally,
} from '../core/router/review-load-outcomes.js';
import {
  foldCostOutcomes,
  type CostOutcomeTally,
} from '../core/router/cost-outcomes.js';
import {
  foldJobCostOutcomes,
  type JobCostOutcomeTally,
} from '../core/router/job-cost-outcomes.js';
import {
  foldTokenMixOutcomes,
  type TokenMixOutcomeTally,
} from '../core/router/token-mix-outcomes.js';
import {
  foldCoverOutcomes,
  type CoverOutcomeTally,
} from '../core/router/cover-outcomes.js';
import {
  foldMarketViewOutcomes,
  type MarketViewOutcomeTally,
} from '../core/router/market-view-outcomes.js';
import {
  foldAttemptIdentityOutcomes,
  type AttemptIdentityOutcomeTally,
} from '../core/router/attempt-identity-outcomes.js';
import {
  foldHandoffOutcomes,
  type HandoffOutcomeTally,
} from '../core/router/handoff-outcomes.js';
import {
  foldFailureClassOutcomes,
  type FailureClassOutcomeTally,
} from '../core/router/failure-class-outcomes.js';
import {
  foldEmptyClassOutcomes,
  type EmptyClassOutcomeTally,
} from '../core/router/empty-class-outcomes.js';
import {
  foldSublaneOutcomes,
  type SublaneOutcomeTally,
} from '../core/router/sublane-outcomes.js';
import {
  foldLaneOverrideOutcomes,
  type LaneOverrideOutcomeTally,
} from '../core/router/lane-override-outcomes.js';
import {
  foldClaimMoveOutcomes,
  type ClaimMoveOutcomeTally,
} from '../core/router/claim-move-outcomes.js';
import {
  foldQueueRerouteOutcomes,
  type QueueRerouteOutcomeTally,
} from '../core/router/queue-reroute-outcomes.js';
import {
  foldExitCodeOutcomes,
  type ExitCodeOutcomeTally,
} from '../core/router/exit-code-outcomes.js';
import {
  foldMergeQueueReasonOutcomes,
  type MergeQueueReasonOutcomeTally,
} from '../core/router/merge-queue-reason-outcomes.js';
import {
  foldUsageGapOutcomes,
  type UsageGapOutcomeTally,
} from '../core/router/usage-gap-outcomes.js';
import {
  foldUsageProvenanceOutcomes,
  type UsageProvenanceOutcomeTally,
} from '../core/router/usage-provenance-outcomes.js';
import {
  foldEmptyVerdicts,
  type EmptyVerdictTally,
} from '../core/router/empty-verdict-outcomes.js';
import {
  foldRedMasterOutcomes,
  type RedMasterOutcomeTally,
} from '../core/router/red-master-outcomes.js';

export const ROUTER_OUTCOMES_USAGE =
  'Usage: ashlr router outcomes [--json] [--runs-dir <dir>] [--lane <lane>] [--limit <1..1000>]\n' +
  'Reads the newest bounded tail of <runs-dir>/metrics/jobs.jsonl (default ASHLR_RUNS_DIR, then ~/.ashlr-runs) joined with metrics/api-spend.jsonl for cost_usd, metrics/merge-events.jsonl for merge_queue, metrics/red-master.jsonl for the standing PR\'s recorded red-master incident (red_master), metrics/launch-cost.jsonl for the recorded launch resource probe, metrics/job-cost-model.jsonl for the modeled per-job spend estimate (modeled_cost_usd), plus <ashlr>/metrics/reward-signals.jsonl fills unresolved merged/ttm_s/ci_wall_s/cost_usd/repo and supplies pool_pct_used, <ashlr>/fleet/cross-review.jsonl supplies the standing PR\'s newest cross-model review verdict (cross_review), <ashlr>/devin/review-signals.jsonl supplies the standing PR\'s newest Devin review-gate observation (review_load); one router.outcome.v1 row per job in the retained window, newest first, truncated=true when older rows were not read. passk is advisory eval evidence, null when unknown. The arms block tallies the recorded ab/arm experiment labels per pair over the retained window, with launch-failure receipt coverage, retry and give-up rates, mean recorded attempt and revert rate; the models block tallies the recorded per-job model per (lane, model) pair over the same window; the lanes block tallies the recorded executor lane per lane — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, recorded merge latency (ttm_s_mean over ttm_known), the recorded empty-finish rate and the merge-queue evidence the lane\'s standing PRs carried (mq_known coverage plus per-signal blocked, check-failure, required-check-failure, checks-passed, conflict, retry and recut member counts) — the per-lane outcome verdict the per-job lane= label, the (lane, model) split, the launch-window lane-yield weight and the merge_queue_reasons/merge_signals blocks pooled across lanes cannot show; the tiers block tallies the recorded queue tier per tier — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the scope-budget verdict the per-job tier= label alone could not answer; the repos block tallies the recorded repo cell per repo — the same figures — the per-repo outcome verdict the market\'s repo_share attention allocation cannot show; the classes block tallies the recorded work_class label per class — the same figures — the per-class outcome verdict the weight fold\'s (work_class, lane) pairs cannot show; the publishes block tallies the publish station\'s recorded class verdict per class — the same figures plus the count the reaper inferred rather than measured — the publish-yield verdict the per-job publish_class label and the finish-to-publish wait cannot show; the batch_sizes block tallies the batch session\'s recorded member count per size — the same figures — the dose-response verdict the per-job batch_size label and the batched/solo cohort tallies cannot show; the launch_failures block tallies the launch_failed receipt\'s recorded reason per reason — jobs, the gave_up/retried action counts, the permanent/retryable class counts, the mean recorded attempt, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the launch-churn verdict the per-job launch_fail_* labels and failure_class\'s give_up-only reason cannot show; the areas block tallies the batch claim\'s recorded area label per source area — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the member task_outcome word tallies — the per-area outcome verdict the batcher\'s area_of grouping and the per-job area label cannot show; the empty_tags block tallies the fleet\'s recorded empty-job WHY tag per tag — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the classifier-calibration verdict the per-job empty_tag label, the weight fold\'s unknown-cohort diagnostic and the recurring-tag backlog\'s unjoined counts cannot show; the provider_walls block tallies the fleet\'s recorded provider-wall lane holds per recorded (trigger, pattern) pair — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the count of holds whose recorded lane joined — the per-wall outcome verdict the per-job provider_wall_* labels, the weight fold\'s per-group trigger tallies, the unknown-cohort wall counts and the backoff backlogs\' recurrence items cannot show, folded by foldProviderWallOutcomes over the whole retained window; the defers block tallies the fleet\'s recorded keep-queued launch verdict per recorded reason — jobs, the count whose row recorded a covering job, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the hold-precision verdict the per-job deferred/defer_reason/defer_repeat_of labels, the precheck-park and ready-skip backlogs\' unjoined counts and the weight fold\'s unknown-cohort diagnostic cannot show, folded by foldDeferOutcomes over the whole retained window; the usage_gaps block tallies the finish row\'s recorded usage_missing capture-gap label per reason — jobs, the count still carrying recorded usage evidence beside the standing label, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the capture-gap outcome verdict the per-job usage_missing field, the weight fold\'s usage coverage tallies and the usage-gap backlog\'s outcome-free recurrence items cannot show, folded by foldUsageGapOutcomes over the whole retained window; the merge_queue_reasons block tallies the merge queue\'s recorded per-PR blocker reasons per reason — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the count of blocked PRs that also recorded conflict, check-failure, retry or recut friction — the queue-friction verdict the per-job merge_queue label, the weight fold\'s per-group merge_queue_blocked_reasons diagnostic and the merge-wait/merge-latency readers\' unjoined counts cannot show, folded by foldMergeQueueReasonOutcomes over the whole retained window; the skip_declines block tallies the skip gate\'s standing recorded decline per decline key — the bounded skip_reason label, code:<n> for a gate-code-only decline or unlabeled — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the decline-precision verdict the per-job skipped/skip_reason/skip_code labels, the jobs-skipped per-job table, the empty-gate backlog\'s unjoined counts and the weight fold\'s unknown-cohort diagnostic cannot show, folded by foldSkipDeclineOutcomes over the whole retained window; the noops block tallies the fleet\'s recorded terminal no-op verdict per recorded reason — the bounded noop_reason label or unlabeled — jobs, the count whose row recorded a covering job, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the verdict-precision verdict the per-job noop/noop_reason/noop_repeat_of labels, the covers block\'s cover-side join, the weight fold\'s unknown-cohort diagnostic and the summary noop= count cannot show, folded by foldNoopOutcomes over the whole retained window; the task_outcomes block tallies the batch member\'s recorded end-of-session word per word — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the per-word conversion verdict the per-job task_outcome label, the areas block\'s nested word counts, the batch-cohort comparison\'s per-cohort word tallies and batcher.tune\'s done+skipped shrink bar cannot show, folded by foldTaskOutcomeOutcomes over the whole retained window; the hint_blocks block tallies the dispatch claim\'s recorded lane-hint blocking codes per distinct code — jobs, the count whose claim also recorded the blocked lane, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the clause-level verdict the per-job lane_hint_blocked_by label, the weight fold\'s per-group lane_blocked_* diagnostics and code tallies and the route-journal backlog\'s hunt text cannot show, folded by foldHintBlockOutcomes over the whole retained window; the recoveries block tallies the fleet\'s recorded claude-recovery spawn links per recorded cause — the respawned -CR1 children\'s jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate, plus the distinct recorded parents that resolved inside the same window and their own standing merge verdicts — the respawn-yield and respawn-precision verdict the per-job recovery_*/spawned_recovery_* labels, the weight fold\'s per-group recovery diagnostics and the claude-recovery backlog\'s unjoined spawn counts cannot show, folded by foldRecoveryOutcomes over the whole retained window; the nodes block tallies the node runner\'s recorded execution verdicts per recorded node — jobs, the succeeded/fenced/failed verdict counts that partition them, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the count whose runner row also recorded a pack — the per-machine verdict the per-job node_* labels, the weight fold\'s per-group node_verdicts evidence and unknown-cohort unknown_node_* diagnostics cannot show, folded by foldNodeOutcomes over the whole retained window; the session_pools block tallies the session pool\'s recorded execution verdicts per recorded verdict — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the count whose finish row also recorded a pool-run id — the per-verdict verdict the per-job session_pool_* labels, the session-lease backlog\'s unjoined lease-expiry counts and the weight fold\'s per-group diagnostics cannot show, folded by foldSessionPoolOutcomes over the whole retained window; the diff_sizes block tallies the finish row\'s recorded diff measurement per size band — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the mean recorded file count — the dose-response verdict the weight fold\'s per-group diff_*_mean evidence, the outside-PR backlogs\' reverted-merge means and the tier scope-budget constants cannot show, folded by foldDiffSizeOutcomes over the whole retained window; the cross_reviews block tallies the standing pull request\'s newest recorded cross-model review verdict per verdict — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the count whose review record carried a parseable at — the review-quality verdict the per-job cross_review label, the weight fold\'s per-group verdict counts and unknown-cohort unknown_cross_review_* diagnostics cannot show, folded by foldCrossReviewOutcomes over the whole retained window; the cross_review_reasons block tallies the standing pull request\'s newest recorded cross-model review verdict and its recorded reason codes per distinct (verdict, code) pair — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the count whose review record carried a parseable at — the review-why verdict the per-verdict cross_reviews block, the weight fold\'s per-group verdict counts and the xreview backlog\'s outcome-free recurrence items cannot show, folded by foldCrossReviewReasonOutcomes over the whole retained window; the market_reasons block tallies the work market\'s recorded route_decision reason codes per distinct code — jobs, the count whose standing decision also recorded a chosen lane, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the decision-code verdict the per-job market_reasons label, the weight fold\'s unknown-cohort unknown_market_reasons diagnostic and the market-ranking backlog\'s unjoined recurrence items cannot show, folded by foldMarketReasonOutcomes over the whole retained window; the market_moves block tallies the work market\'s recorded routing decisions per (market_preferred → market_lane) pair — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate, the count whose decision also recorded an override reason, and the decision-vs-launch fidelity counts (landed on the chosen lane, diverged onto a different recorded lane, ran_anyway when the market routed nowhere and the job still ran) — the move-outcome verdict the per-job market_* labels, the weight fold\'s reason-code diagnostics and the unfed report\'s outcome-free pair counts cannot show, folded by foldMarketMoveOutcomes over the whole retained window; the market_rejected block tallies the work market\'s recorded per-lane rejections per (rejected lane, reason code) pair — jobs, the count whose standing decision also recorded a chosen lane, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the refusal-surface verdict the per-job market_rejected label, the market_moves block\'s chosen-side pairs, the market_reasons block\'s decision-level codes, the hint_blocks block\'s preferred-lane claim-side codes and the unfed report\'s outcome-free per-lane blocking counts cannot show, folded by foldMarketRejectedOutcomes over the whole retained window; the market_views block tallies the work market\'s recorded per-lane view at decision time per (signal, band) — the ranking_inputs snapshot each route_decision row carried for the lane that actually ran the job, joined as market_view: yield_rate, empty_rate and utilization on fixed ladders, latency_s on the fleet\'s canonical seconds ladder, cost_class and posture as recorded bounded labels — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the exact in-band mean of the signal\'s own figure — the market-calibration verdict the per-job market_view label, the market_moves block\'s chosen-side pairs, the market_rejected block\'s refusal surface, the unfed report\'s outcome-free per-lane blocks and the market-ranking backlog\'s recurrence items cannot show, folded by foldMarketViewOutcomes over the whole retained window; the merge_signals block tallies the merge queue\'s recorded per-PR signals per signal kind — blocked, conflict, check_observed, check_failed, required_check_failed, checks_passed, retried, retry_failed, recut, auto_merge_enabled and auto_merge_disabled — jobs, the summed recorded instances of the kind, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the queue-friction verdict the per-job merge_queue label, the weight fold\'s per-group merge_queue_*_known evidence and unknown-cohort unknown_merge_queue_* diagnostics and the merge-latency readers\' per-PR delay scores cannot show, folded by foldMergeSignalOutcomes over the whole retained window; the wall_times block tallies the finish row\'s recorded run wall time per duration band — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the time dose-response verdict the per-job wall_s label, every sibling tally\'s wall_s_mean and the tier scope-budget constants cannot show, folded by foldWallTimeOutcomes over the whole retained window; the passk_bands block tallies the advisory pass^k score joined from the standing eval.lane-scores.v1 projection per score band — jobs, the count of distinct recorded (lane, model) pairs the cell\'s scores were looked up under, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the mean recorded score inside the band — the eval-calibration verdict the per-job passk label, the weight fold\'s per-group passk_mean evidence and lane-rank\'s advisory evalScore cannot show, folded by foldPasskOutcomes over the whole retained window; the phase_times block tallies the recorded lifecycle phase durations per (phase, duration band) — queue_wait_s (arrival → first dispatch), publish_wait_s (finish → publish) and ci_wall_s (ci_start → ci_complete) — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the mean recorded phase seconds — the phase dose-response verdict the per-job phase labels, job-latency\'s per-job phase projection, the merge-latency readers\' ttm_s evidence and every sibling tally\'s wall_s_mean cannot show, folded by foldPhaseTimesOutcomes over the whole retained window; the launch_postures block tallies the dispatching host\'s recorded memory posture at the job\'s last launch per (signal, band) — mem_free_pct inside [0, 100] in headroom-first pct_80_100 … pct_0_20 quintiles, swap_gb non-negative in low-debt-first gb_0_1 … gb_64_plus steps — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the exact in-band mean of the signal\'s own figure — the launch-pressure dose-response verdict the pair\'s absence from every per-job line, the weight fold\'s unread fields and the admission gate\'s per-tick memory-pressure/swap-growth thresholds cannot show, folded by foldLaunchPostureOutcomes over the whole retained window; the pool_throttles block tallies the fleet\'s recorded slot-throttle detections per recorded kind — the pool receipt\'s kind inside the producer\'s closed CLS vocabulary (credits_exhausted, usage_limit, model_capacity, rate_limit) — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the exact mean of each recorded detection-time posture figure over its own coverage — the per-class outcome verdict the per-job pool_* labels, the weight fold\'s per-group pool_kinds diagnostics and unknown-cohort unknown_pool_kinds census, the sibling provider_walls block\'s confirmed-hold verdicts and the launch-posture block\'s dispatch-time bands cannot show, folded by foldPoolThrottleOutcomes over the whole retained window; the launch_costs block tallies the fleet\'s recorded first-minute launch resource probe per (signal, band) — launch_peak_processes, launch_mean_cpu_pct and launch_peak_cpu_pct on fixed ladders running calm to the feed\'s storm bounds (>=100 session processes, >=800% of one core) — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate, the exact in-band mean of the signal\'s own figure and the measured/partial coverage split — the per-band outcome verdict the per-job launch_cost_* labels, the weight fold\'s per-group figure-mean diagnostics, the launch-cost backlog feed\'s coverage/storm items and the launch-posture block\'s host-level dispatch-time bands cannot show, folded by foldLaunchCostOutcomes over the whole retained window; the review_loads block tallies the standing pull request\'s newest recorded Devin review-gate observation per (state, findings-cohort) cell — refused (the gate declined; its contract never fetches findings, band not_fetched), triggered with a recorded zero item count (clean), triggered with a recorded count of one or more (findings) and triggered with the failed fetch (unknown, findingsCount null) — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the exact mean recorded devin-bot item count over its own coverage — the review-load verdict the per-job review_load label, the devin signals report\'s outcome-free journal rollup, the weight fold\'s per-group review_load evidence and the sibling cross_reviews block\'s verdict tally cannot show, folded by foldReviewLoadOutcomes over the whole retained window; the costs block tallies the recorded per-job cost figures per (signal, band) — cost_usd, tokens_total, acus and pool_pct_used in their own units, never summed — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the exact in-band mean of the signal\'s own figure — the per-band outcome verdict the per-job cost labels and the weight fold\'s per-group figure-mean diagnostics cannot show, folded by foldCostOutcomes over the whole retained window; the job_costs block tallies the job-cost-model ledger\'s recorded modeled_cost_usd per recorded lane over the modeled-spend cohort — jobs, mean modeled spend, modeled dollars per held merge (modeled_per_merge_usd, the modeled analog of cost_per_merged_usd), resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean billed cost, mean wall and the recorded empty-finish rate — the per-lane modeled-cost verdict the per-job modeled_cost_usd label, the weight fold\'s per-(work_class, lane) modeled_cost_usd_mean advisory and the costs block\'s cost_usd bands (which subscription lanes never record) cannot show: which executor lanes\' modeled spend actually buys held merges and at what modeled cost per merge, folded by foldJobCostOutcomes over the whole retained window; the token_mix block tallies the finish row\'s recorded token breakdown per recorded lane — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate, the mean recorded tokens_total and the mean shares of fresh input, cache reads, cache writes and output over the outcomes carrying a complete breakdown — the per-lane composition verdict the per-job tokens_total label and the costs block\'s volume bands cannot show, folded by foldTokenMixOutcomes over the whole retained window; the covers block tallies the fleet\'s recorded covering-job links per (kind, reason) — the keep-queued hold\'s defer_repeat_of and the terminal no-op\'s noop_repeat_of — links, the self-link count, the distinct non-self covers cited, the covers that resolved inside the window versus aged out, and the known covers\' standing merge verdicts (open, closed unmerged, held, reverted) with the held-merge rate — the dedupe-precision verdict the per-job defer_repeat_of/noop_repeat_of labels and the own-side coverage counts cannot show, folded by foldCoverOutcomes over the whole retained window; the attempt_identities block tallies the fleet\'s recorded attempt identities per identity value carried by at least two outcomes — the claim rows\' task_hash (normalized task text, stable across re-cuts and re-routes), prompt_hash (whole prompt bytes) and rebase_hash (the rebase request\'s retry-cap key) — members, the distinct lanes and base commits they span, resolved, held and reverted merges with the held-merge rate, the count of distinct realized verdict classes (converged versus diverged), CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate, and the count of members whose standing verdict is a recorded keep-queued hold, terminal no-op or skip-gate decline — the duplicate-work verdict the recorded-but-undisplayed per-job identity fields and the own-side verdict tallies cannot show, folded by foldAttemptIdentityOutcomes over the whole retained window; the handoffs block tallies the fleet\'s recorded session-handoff advisories per recorded (trigger, lane, target) triple — rate-limit run-death receipts and quota-exhausted zero-quota receipts with the market\'s chosen target — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the advisory-target fidelity counts (landed on the recorded target, diverged onto a different recorded lane) — the per-advisory outcome verdict the per-job handoff_* labels, the weight fold\'s per-group handoff diagnostics and unknown-cohort census, the session-failover backlog\'s unjoined recurrence items and the provider_walls block\'s confirmed-hold verdicts cannot show, folded by foldHandoffOutcomes over the whole retained window; the failure_classes block tallies the job\'s standing recorded failure classification per class — the finish row\'s failure_class/failure_reason/pool_error label or a launch_failed give_up row\'s reason, whichever recognized row stood newest — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the transient-versus-terminal verdict the per-job failure_class label, the launch_failures block\'s launch-receipt view and the weight fold\'s unknown-cohort unknown_failure_classes diagnostic cannot show, folded by foldFailureClassOutcomes over the whole retained window; the empty_classes block tallies the finish row\'s recorded empty-diff classification per class — no_diff clean-exit no-op, error nonzero-exit/pool-error infrastructure share, unknown no-recorded-exit capture gap — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the classifier verdict the per-job empty_class label, the weight fold\'s unknown-cohort unknown_empty_classes diagnostic, the empty_tags block\'s post-hoc WHY tag and the dispatcher\'s per-lane 24h empty_error_rate rollup cannot show joined to realized outcomes, folded by foldEmptyClassOutcomes over the whole retained window; the sublanes block tallies the dispatch-stamped sublane label per recorded word — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the broker-share cohort\'s realized yield the per-job sublane label, lane-auto-score\'s deliberate model-cell exclusion and the per-lane tallies cannot show, folded by foldSublaneOutcomes over the whole retained window; the lane_overrides block tallies the dispatch claim\'s recorded lane-override verdict per recorded reason — jobs, the count whose claim also recorded the lane it left, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the claim-side override cohort\'s realized yield the per-job lane_override/lane_hint labels, the weight fold\'s per-group lane_overrides_known/lane_override_reasons diagnostics, the unfed report\'s outcome-free override counts and the market-side market_moves/market_reasons decision tallies cannot show, folded by foldLaneOverrideOutcomes over the whole retained window; the claim_moves block tallies the dispatch claim\'s recorded lane moves per recorded (lane_hint → lane) pair — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate, the cell\'s recorded override-reason tally and the launch-vs-decision fidelity counts (market_matched when the claim\'s pair equals the market\'s newest recorded pair, market_diverged when the fully recorded pairs differ) — the launch-move cohort\'s realized yield the per-job lane_hint/lane_override labels, the lane_overrides and hint_blocks per-reason/per-code rollups, the weight fold\'s per-group diagnostics and the market-side market_moves decision tallies cannot show, folded by foldClaimMoveOutcomes over the whole retained window; the queue_reroutes block tallies the Leader\'s recorded queue re-routes per recorded (queue_reroute_from → queue_reroute_to) pair — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate, the cell\'s recorded reason-code tally and the re-hint fidelity counts (landed when the standing lane equals the receipt\'s target, diverged on a different recorded lane, ran_from when the job ran on the lane it was moved off) — the expiring-quota re-hint cohort\'s realized yield the per-job queue_reroute_* labels and the market-side market_moves decision tallies cannot show, folded by foldQueueRerouteOutcomes over the whole retained window; the empty_verdicts block tallies the fleet\'s recorded finish productivity verdict per verdict — empty for a finish row that recorded no publishable diff, produced for one that recorded a diff — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded diff-size means — the cohort-level realized-yield split the per-job empty= label, every per-group tally\'s empty_rate figure, the empty_class/empty_tag cause folds and phm fleet empties\' cause grouping cannot show, folded by foldEmptyVerdicts over the whole retained window; the usage_provenance block tallies the finish row\'s recorded usage provenance per recorded (kind, label) — kind=source for a usage_source measurement path (devin-sessions-db, claude-result-json, tokens-line), kind=missing for a usage_missing capture-gap reason — jobs, the tokens_known capture-success count of members with a recorded tokens_total, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the capture-completeness verdict the weight fold\'s usage_missing/usage_sources top-label diagnostics and the token-mix/cost blocks\' measured figures cannot show joined to realized outcomes, folded by foldUsageProvenanceOutcomes over the whole retained window; the exit_codes block tallies the finish row\'s recorded run exit status per derived class — zero the recorded clean exit, timeout the recorded 124 max-runtime kill verdict, signal a recorded negative value or shell 128+n status, nonzero every other recorded nonzero status — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall and the recorded empty-finish rate — the run-status dose verdict the per-job exit_code label, the weight fold\'s unknown_nonzero_exit count, the empty-only empty_class/failure_reason coverage, the devin-pool-only failure_class and session-lifecycle\'s abandoned mapping cannot show, folded by foldExitCodeOutcomes over the whole retained window; the red_masters block tallies the merge pipeline\'s recorded red-default-branch incident per recorded incident state — unresolved while the standing red-master record carries no fix span at the report cutoff (including a fix that landed after it), fixed once the journal recorded the detection-to-fix span — jobs, resolved, held and reverted merges, the held-merge rate, CI first-pass rate, mean cost, mean wall, the recorded empty-finish rate and the mean recorded minutes_to_fix — the culprit-cohort verdict the per-job red_master= label, the weight fold\'s per-group red_master_known/red_master_unresolved/red_master_minutes_to_fix_mean diagnostics and the merge-bisect backlog\'s outcome-free fix queueing cannot show, folded by foldRedMasterOutcomes over the whole retained window. Exit 0 report (a missing ledger reports state=missing, not an error), 1 unreadable/non-file ledger, 2 usage.';const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

interface RouterOutcomesArgs {
  runsDir?: string;
  lane?: string;
  limit: number;
  json: boolean;
}

function parseArgs(args: string[]): RouterOutcomesArgs | null {
  const parsed: RouterOutcomesArgs = { limit: DEFAULT_LIMIT, json: false };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') {
      if (seen.has(arg)) return null;
      seen.add(arg);
      parsed.json = true;
      continue;
    }
    if (arg !== '--runs-dir' && arg !== '--lane' && arg !== '--limit') return null;
    if (seen.has(arg)) return null;
    seen.add(arg);
    const value = args[++i];
    if (value === undefined || value === '' || value.startsWith('--')) return null;
    if (arg === '--runs-dir') {
      if (!isAbsolute(value)) return null;
      parsed.runsDir = value;
    } else if (arg === '--lane') {
      parsed.lane = value;
    } else {
      const limit = Number(value);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) return null;
      parsed.limit = limit;
    }
  }
  return parsed;
}

export interface RouterOutcomesReport {
  schema: 'router.outcomes.v1';
  state: RouterOutcomeRead['state'];
  path: string;
  eval_state: RouterOutcomeRead['eval_state'];
  /** Health of the api-spend.jsonl tail behind spend-derived cost_usd. */
  spend_state: RouterOutcomeRead['spend_state'];
  /** True when the spend tail was cut and spend-derived costs were withheld. */
  spend_truncated: boolean;
  /** Health of the work-market.jsonl tail behind work_class joins. */
  market_state: RouterOutcomeRead['market_state'];
  /** True when the market tail was cut; joined classes cover only the newest bytes. */
  market_truncated: boolean;
  /** Health of the empty-tags.jsonl tail behind empty_tag joins. */
  empty_tag_state: RouterOutcomeRead['empty_tag_state'];
  /** True when the empty-tags tail was cut; joined tags cover only the newest bytes. */
  empty_tag_truncated: boolean;
  /** Health of the dupcheck.jsonl tail behind dupcheck_* joins. */
  dupcheck_state: RouterOutcomeRead['dupcheck_state'];
  /** True when the dupcheck tail was cut; joined evidence covers only the newest bytes. */
  dupcheck_truncated: boolean;
  /** Health of the merge-events.jsonl tail behind merge_queue joins. */
  merge_events_state: RouterOutcomeRead['merge_events_state'];
  /** True when the merge-events tail was cut; joined evidence covers only the newest bytes. */
  merge_events_truncated: boolean;
  /** Health of the red-master.jsonl tail behind red_master joins. */
  red_master_state: RouterOutcomeRead['red_master_state'];
  /** True when the red-master tail was cut; joined evidence covers only the newest bytes. */
  red_master_truncated: boolean;
  /** Health of the revert-outcomes.jsonl ledger behind scan-detected revert joins. */
  revert_ledger_state: RouterOutcomeRead['revert_ledger_state'];
  /** Health of the authority ledger's verified index behind authority-recorded revert joins. */
  authority_state: RouterOutcomeRead['authority_state'];
  /** Health of the reward-signals.jsonl tail behind the reward-signal joins. */
  reward_state: RouterOutcomeRead['reward_state'];
  /** True when the reward tail was cut; joined evidence covers only the newest bytes. */
  reward_truncated: boolean;
  /** Health of the launch-cost.jsonl tail behind the launch_cost_* joins. */
  launch_cost_state: RouterOutcomeRead['launch_cost_state'];
  /** True when the launch-cost tail was cut; joined evidence covers only the newest bytes. */
  launch_cost_truncated: boolean;
  /** Health of the cross-review.jsonl tail behind cross_review joins. */
  cross_review_state: RouterOutcomeRead['cross_review_state'];
  /** True when the cross-review tail was cut; joined verdicts cover only the newest bytes. */
  cross_review_truncated: boolean;
  /** Health of the review-signals.jsonl tail behind review_load joins. */
  review_signal_state: RouterOutcomeRead['review_signal_state'];
  /** True when the review-signal tail was cut; joined observations cover only the newest bytes. */
  review_signal_truncated: boolean;
  /** Health of the job-cost-model.jsonl tail behind modeled_cost_usd joins. */
  job_cost_state: RouterOutcomeRead['job_cost_state'];
  /** True when the job-cost-model tail was cut; joined modeled values cover only the newest bytes. */
  job_cost_truncated: boolean;
  /** Jobs with at least one folded outcome row, after --lane filtering. */
  total: number;
  /** Rows actually returned (newest first, capped by --limit). */
  returned: number;
  limit: number;
  malformed_rows: number;
  unattached_rows: number;
  ambiguous_urls: number;
  /** Rows keyed by RQ-BATCH-* session ids — batch-session infrastructure, never outcomes. */
  session_rows: number;
  /** True when the ledger exceeded the retained tail; counts cover only the newest bytes. */
  truncated: boolean;
  outcomes: RouterOutcome[];
  /**
   * Per-(ab, arm) experiment tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldExperimentArms (src/core/router/experiment-arms.ts): the
   * dispatch-stamped A/B labels aggregated into outcome rates,
   * launch-failure receipt breakdowns and their evidence denominators.
   * Empty when no retained outcome carried an ab or arm label.
   */
  arms: ExperimentArmTally[];
  /**
   * Per-(lane, model) execution tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldModelOutcomes (src/core/router/model-outcomes.ts): the recorded
   * launch model aggregated into the held-merge rate, CI first-pass
   * rate, mean cost and mean wall each (lane, model) cell recorded —
   * the model-level verdict the per-job `model=` label and the
   * lane-pooled weight/seat evidence cannot show. Empty when no
   * retained outcome carried a recorded model.
   */
  models: ModelOutcomeTally[];
  /**
   * Per-lane execution tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldLaneOutcomes (src/core/router/lane-outcomes.ts): the recorded
   * executor lane (the jobs.jsonl `lane` cell or its `pool`/`arm`
   * dialect alias) aggregated into the held-merge rate, CI
   * first-pass rate, mean cost, mean wall, recorded merge latency
   * (ttm_s_mean over ttm_known) and recorded empty-finish rate each
   * lane cell recorded, plus the merge-queue evidence the lane's
   * standing PRs carried — mq_known coverage and the per-signal
   * blocked/check-failure/required-check-failure/checks-passed/
   * conflict/retry/recut member counts — the per-lane merge-pipeline
   * verdict the per-job `lane=` label, the (lane, model) split, the
   * launch-window lane-yield weight, the weight fold's
   * (work_class, lane) proposals and the merge_queue_reasons /
   * merge_signals blocks pooled across lanes cannot show. Empty when
   * no retained outcome carried a recorded lane.
   */
  lanes: LaneOutcomeTally[];
  /**
   * Per-tier execution tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldTierOutcomes (src/core/router/tier-outcomes.ts): the recorded
   * queue tier aggregated into the held-merge rate, CI first-pass
   * rate, mean cost, mean wall and recorded empty-finish rate each
   * tier cell recorded — the scope-budget verdict (docs/QUEUE.md's
   * tier-scaled session budgets) the per-job `tier=` label and the
   * tier-as-secondary-key consumers cannot show. Empty when no
   * retained outcome carried a recorded tier.
   */
  tiers: TierOutcomeTally[];
  /**
   * Per-repo execution tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldRepoOutcomes (src/core/router/repo-outcomes.ts): the recorded
   * repo cell (a bare fleet name or an `owner/repo` pair, verbatim)
   * aggregated into the held-merge rate, CI first-pass rate, mean
   * cost, mean wall and recorded empty-finish rate each repo cell
   * recorded — the per-repo outcome verdict the work market's
   * repo_share attention allocation cannot show. Empty when no
   * retained outcome carried a recorded repo.
   */
  repos: RepoOutcomeTally[];
  /**
   * Per-work-class execution tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldWorkClassOutcomes (src/core/router/work-class-outcomes.ts):
   * the recorded work_class label (the market's task-type
   * classification or an explicit jobs-row class, verbatim)
   * aggregated into the held-merge rate, CI first-pass rate, mean
   * cost, mean wall and recorded empty-finish rate each class cell
   * recorded — the per-class outcome verdict the weight fold's
   * (work_class, lane) pairs and lane-auto-score's fused index cannot
   * show. Class joins ride the market ledger's newest route_decision
   * row, so a cut market tail leaves the cells covering only the
   * newest bytes (market_truncated). Empty when no retained outcome
   * carried a recorded class.
   */
  classes: WorkClassOutcomeTally[];
  /**
   * Per-publish-verdict tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldPublishOutcomes (src/core/router/publish-outcomes.ts): the
   * publish station's recorded `class` verdict (reap-one.sh's RESULT
   * receipt — `pr`, `archived`, `empty`, `denied`, `unknown`,
   * `abort_<word>`) aggregated into jobs, resolved, held and reverted
   * merges, the held-merge rate, CI first-pass rate, mean cost, mean
   * wall, the recorded empty-finish rate and the count the reaper
   * inferred rather than measured — the publish-yield verdict the
   * per-job `publish_class=` label and the finish→publish wait
   * boundary alone could not answer. Empty when no retained outcome
   * carried a recorded publish class.
   */
  publishes: PublishOutcomeTally[];
  /**
   * Per-batch-size tallies folded from every outcome in the retained
   * window — not just the returned page — by
   * foldBatchSizeOutcomes (src/core/router/batch-size-outcomes.ts):
   * the batch session's recorded `batch_size` member count (the
   * RQ-BATCH-* wrapper's own launch/finish receipt, joined onto each
   * member outcome) aggregated into jobs, resolved, held and reverted
   * merges, the held-merge rate, CI first-pass rate, mean cost, mean
   * wall and the recorded empty-finish rate — the dose-response
   * verdict the per-job `batch_size=` label, the batched/solo cohort
   * tallies and the batcher's size constants alone could not answer.
   * Cells sort by member count ascending — the size ladder the
   * batcher tunes. Empty when no retained outcome's batch session
   * recorded a member count.
   */
  batch_sizes: BatchSizeOutcomeTally[];
  /**
   * Per-launch-failure-reason tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldLaunchFailureOutcomes (src/core/router/launch-failure-outcomes.ts):
   * the launch_failed receipt's recorded `reason` label (dispatchd's
   * launch_precheck vocabulary — launch_timeout, launch_interrupted,
   * local_backend_unavailable, authentication, resource_exhausted,
   * provider_unavailable, launch_script_error) aggregated into jobs,
   * the gave_up/retried action counts, the permanent/retryable class
   * counts, the mean recorded attempt, resolved, held and reverted
   * merges, the held-merge rate, CI first-pass rate, mean cost, mean
   * wall and the recorded empty-finish rate — the launch-churn verdict
   * the per-job launch_fail_* labels and failure_class's give_up-only
   * reason alone could not answer. Empty when no retained outcome
   * carried a recorded launch failure.
   */
  launch_failures: LaunchFailureOutcomeTally[];
  /**
   * Per-source-area tallies folded from every outcome in the retained
   * window — not just the returned page — by
   * foldBatchAreaOutcomes (src/core/router/batch-area-outcomes.ts):
   * the batch claim's recorded `area` label (batcher.area_of's output
   * — `src/<a>/<b>`, `<top>/<a>`, `test/<a>` or `family:<PFX>`, newest
   * claim stands) aggregated into jobs, resolved, held and reverted
   * merges, the held-merge rate, CI first-pass rate, mean cost, mean
   * wall, the recorded empty-finish rate and the member task_outcome
   * word tallies — the per-area outcome verdict the batcher's own
   * grouping and the per-job `area=` label alone could not answer.
   * Only batched member jobs carry the label; unbatched work joins no
   * cell. Cells sort by jobs descending then area ascending, capped at
   * BATCH_AREA_MAX_CELLS. Empty when no retained outcome carried a
   * recorded area.
   */
  areas: BatchAreaOutcomeTally[];
  /**
   * Per-empty-tag tallies folded from every outcome in the retained
   * window — not just the returned page — by
   * foldEmptyTagOutcomes (src/core/router/empty-tag-outcomes.ts):
   * the fleet's recorded empty-job WHY tag (the `job.empty-tag.v1`
   * rows empty-tag-sync and `phm jobs empty --record` append —
   * `already_done`, `pool_cap`, `blocked`, `no_change_needed`,
   * `unknown`) aggregated into jobs, resolved, held and reverted
   * merges, the held-merge rate, CI first-pass rate, mean cost, mean
   * wall and the recorded empty-finish rate — the
   * classifier-calibration verdict the per-job `empty_tag=` label,
   * the weight fold's unknown-cohort diagnostic and the
   * recurring-tag backlog's unjoined counts alone could not answer.
   * The tag describes an empty episode the job experienced, not its
   * final state, so a tagged job that later merged still tallies —
   * merge_rate is the diagnosed-episode cohort's yield and
   * empty_rate the share still standing empty. Cells sort by jobs
   * descending then tag, capped at EMPTY_TAG_OUTCOMES_MAX_CELLS.
   * Empty when no retained outcome carried a recorded empty tag —
   * including when the tags ledger was not read, which leaves every
   * `empty_tag` null (empty_tag_state reports the coverage).
   */
  empty_tags: EmptyTagOutcomeTally[];
  /**
   * Per-provider-wall tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldProviderWallOutcomes (src/core/router/provider-wall-outcomes.ts):
   * the fleet's recorded `autobackoff_hold` receipt — dispatchd's
   * confirmed provider-wall lane hold, the usage/quota and auth
   * backoff scanners' verdict folded as `provider_wall_trigger`/
   * `provider_wall_pattern`/`provider_wall_lane` — aggregated per
   * recorded (trigger, pattern) pair into jobs, resolved, held and
   * reverted merges, the held-merge rate, CI first-pass rate, mean
   * cost, mean wall, the recorded empty-finish rate and the count of
   * holds whose recorded lane joined — the per-wall outcome verdict
   * the per-job `provider_wall_*=` labels, the weight fold's
   * per-group trigger tallies (known-cohort diagnostics and the
   * unknown-cohort counts) and the backoff backlogs' recurrence
   * items alone could not answer. The receipt is attempt evidence,
   * not a terminal verdict, and a hold describes the job's newest
   * recognized receipt — a job that recovered and merged still
   * tallies, so merge_rate is the walled cohort's yield, never a
   * causal claim. Cells sort by jobs descending, then trigger
   * (unresolved families last), then pattern, capped at
   * PROVIDER_WALL_OUTCOMES_MAX_CELLS. Empty when no retained outcome
   * carried a recorded provider-wall hold.
   */
  provider_walls: ProviderWallOutcomeTally[];
  /**
   * Per-keep-queued-reason tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldDeferOutcomes (src/core/router/defer-outcomes.ts): the
   * fleet's standing recorded keep-queued verdict (`deferred ===
   * true` — dispatchd's `dispatch_deferred`/`precheck_parked`
   * receipts and `recut_admission` defer actions no later dispatch,
   * decline or recut verdict superseded) tallied per recorded
   * `defer_reason` — the weight fold's `unknown_defer_reasons`
   * vocabulary verbatim (`active-attempt`, `duplicate-request`,
   * `recut-in-flight`, the precheck park reasons, `unlabeled` when
   * the hold recorded no reason) — aggregated into jobs, the count
   * whose row recorded a covering job (`defer_repeat_of` non-null),
   * resolved, held and reverted merges, the held-merge rate, CI
   * first-pass rate, mean cost, mean wall and the recorded
   * empty-finish rate. This is the hold-precision verdict the
   * per-job `deferred=`/`defer_reason=`/`defer_repeat_of=` labels,
   * the precheck-park and ready-skip backlogs' unjoined counts and
   * the weight fold's unknown-cohort diagnostic cannot show: which
   * recorded keep-queued reasons precede held merges — work the
   * fleet held for a covering attempt or a bounded retry that
   * landed anyway — and which precede work that never resolves. A
   * standing hold is a launch decision, not a terminal verdict, so
   * held-then-merged jobs still tally and a cell's merge_rate is
   * the hold cohort's realized yield. Cells sort by jobs descending
   * then reason, capped at DEFER_OUTCOMES_MAX_CELLS. Empty when no
   * retained outcome's standing verdict is a recorded keep-queued
   * hold.
   */
  defers: DeferOutcomeTally[];
  /**
   * Per-skip-decline tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldSkipDeclineOutcomes (src/core/router/skip-decline-outcomes.ts):
   * the skip gate's standing recorded decline (`skipped === true` —
   * dispatchd's `skipped_empty`/`precheck_skip` receipts and restock's
   * empty gate no later dispatch or dry-run superseded) tallied per
   * recorded decline key — the weight fold's `unknown_skip_reasons`
   * vocabulary verbatim: the bounded `skip_reason` label, `code:<n>`
   * for a gate-code-only decline, `unlabeled` when the decline
   * recorded neither — aggregated into jobs, resolved, held and
   * reverted merges, the held-merge rate, CI first-pass rate, mean
   * cost, mean wall and the recorded empty-finish rate. This is the
   * decline-precision verdict the per-job `skipped=`/`skip_reason=`/
   * `skip_code=` labels, `phm jobs skipped`'s unjoined per-job table,
   * the empty-gate backlog's unjoined counts and the weight fold's
   * unknown-cohort diagnostic cannot show: which recorded decline
   * reasons precede held merges — work the fleet declined to launch
   * that landed anyway — and which precede work that never resolves.
   * A standing decline is a launch decision, not a terminal verdict,
   * so declined-then-merged jobs still tally and a cell's merge_rate
   * is the decline cohort's realized yield. Cells sort by jobs
   * descending then key, capped at SKIP_DECLINE_OUTCOMES_MAX_CELLS.
   * Empty when no retained outcome's standing verdict is a recorded
   * decline.
   */
  skip_declines: SkipDeclineOutcomeTally[];
  /**
   * Per-no-op-reason tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldNoopOutcomes (src/core/router/noop-outcomes.ts): the
   * fleet's standing recorded terminal no-op verdict (`noop ===
   * true` — dispatchd's already-merged/terminal-target admission,
   * recut-skip and repair-freshness verdicts and restock's
   * precheck retirements, the empty-family outcome rows no later
   * launch decision superseded) tallied per recorded
   * `noop_reason` — the weight fold's `unknown_noop_reasons`
   * vocabulary verbatim (`already-merged`, the `target_pr_*`
   * family, `recut-already-merged`, the precheck retirement
   * labels, `unlabeled` when the verdict recorded no reason) —
   * aggregated into jobs, the count whose row recorded a
   * covering job (`noop_repeat_of` non-null), resolved, held and
   * reverted merges, the held-merge rate, CI first-pass rate,
   * mean cost, mean wall and the recorded empty-finish rate.
   * This is the verdict-precision verdict the per-job
   * `noop=`/`noop_reason=`/`noop_repeat_of=` labels, the `covers`
   * block's cover-side join (which sees only verdicts that
   * recorded a covering job), the weight fold's unknown-cohort
   * diagnostic and the summary `noop=` count cannot show: which
   * recorded no-op reasons coincide with held merges — the
   * fleet judged the work already covered and the merge
   * evidence stands — and which precede work that never
   * resolves or closed unmerged. The verdict is terminal in
   * intent yet merge and outcome evidence still lands
   * independently — a job no-op'd and later recorded as merged
   * still tallies — so a cell's merge_rate is the recorded
   * no-op cohort's realized yield, never a causal claim. Cells
   * sort by jobs descending then reason, capped at
   * NOOP_OUTCOMES_MAX_CELLS. Empty when no retained outcome's
   * standing verdict is a recorded terminal no-op.
   */
  noops: NoopOutcomeTally[];
  /**
   * Per-member-word tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldTaskOutcomeOutcomes (src/core/router/task-outcome-outcomes.ts):
   * the batch member's recorded end-of-session word (the
   * `task_outcome` receipt dispatchd's reap writes per member —
   * `done`/`skipped` handed the line to its own publish,
   * `failed`/`deferred`/`unreported` requeued it to run solo,
   * batcher.OUTCOMES' closed five-word vocabulary, newest
   * recognized row stands) aggregated into jobs, resolved, held and
   * reverted merges, the held-merge rate, CI first-pass rate, mean
   * cost, mean wall and the recorded empty-finish rate — the
   * per-word conversion verdict the per-job `task_outcome=` label,
   * the `areas` block's nested word counts, the batch-cohort
   * comparison's per-cohort word tallies and batcher.tune's
   * done+skipped shrink bar alone could not answer. The word is
   * the session's end verdict, not the job's final state — a
   * `failed` member that merged on its solo retry still tallies
   * under its recorded word, so merge_rate is the word cohort's
   * realized yield, never a causal claim. Only batched members
   * carry the label; solo jobs and members whose receipt aged out
   * of the retained tail join no cell. Cells sort by jobs
   * descending then word, capped at TASK_OUTCOME_OUTCOMES_MAX_CELLS.
   * Empty when no retained outcome carried a recorded word.
   */
  task_outcomes: TaskOutcomeTally[];
  /**
   * Per-blocking-code tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldHintBlockOutcomes (src/core/router/hint-block-outcomes.ts):
   * the dispatch claim's recorded lane-hint blocking codes (the
   * rejected preferred lane's `reason_codes` the market's
   * route_decision recorded, joined as `lane_hint_blocked_by`)
   * aggregated per distinct code into jobs, the hinted count
   * (claims that also recorded the blocked lane), resolved, held
   * and reverted merges, the held-merge rate, CI first-pass rate,
   * mean cost, mean wall and the recorded empty-finish rate — the
   * clause-level verdict the per-job `lane_hint_blocked_by=` label,
   * the weight fold's per-group `lane_blocked_*` diagnostics and
   * code tallies (`lane_override_reasons`, `market_rejected_reasons`,
   * `unknown_market_*`) and the route-journal backlog's hunt text
   * cannot show: which recorded
   * blocking codes precede held merges and first-pass CI, which
   * precede work that never resolves, and whether a recorded block
   * is capacity noise or a predictor of bad outcomes. An outcome
   * joins each distinct code its standing claim's list carries —
   * cells overlap by design; a recorded empty list (`[]`, the
   * market's "nothing blocked it" verdict) and unrecorded claims
   * join no cell. Cells sort by jobs descending then code, capped
   * at HINT_BLOCK_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome's standing claim recorded a blocking code.
   */
  hint_blocks: HintBlockOutcomeTally[];
  /**
   * Per-recovery-reason tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldRecoveryOutcomes (src/core/router/recovery-outcomes.ts):
   * the fleet's recorded claude-recovery spawn links aggregated
   * into the respawned `-CR1` children's jobs, resolved, held and
   * reverted merges, held-merge rate, CI first-pass rate, mean
   * cost, mean wall and recorded empty-finish rate per recorded
   * cause (`unlabeled` when the link recorded no usable reason),
   * plus the parent side — `parents_known` distinct recorded
   * parents that resolved inside the same window and their own
   * standing merge verdicts, the respawn-precision verdict the
   * per-job `recovery_*`/`spawned_recovery_*` labels, the weight
   * fold's per-group recovery diagnostics and the claude-recovery
   * backlog's unjoined spawn counts cannot show. Cells sort by
   * jobs descending then reason, capped at
   * RECOVERY_OUTCOMES_MAX_CELLS. Empty when no retained outcome
   * carried a recorded spawn link.
   */
  recoveries: RecoveryOutcomeTally[];
  /**
   * Per-node tallies folded from every outcome in the retained
   * window — not just the returned page — by foldNodeOutcomes
   * (src/core/router/node-outcomes.ts): the node runner's recorded
   * execution verdicts (`phm-node-runner.v1` finish rows joined as
   * `node_outcome`/`node_id`/`node_pack`) aggregated per recorded
   * node into jobs, the succeeded/fenced/failed verdict counts that
   * partition them, resolved, held and reverted merges, the
   * held-merge rate, CI first-pass rate, mean cost, mean wall, the
   * recorded empty-finish rate and the count whose runner row also
   * recorded a pack — the per-machine verdict the per-job
   * `node_*=` labels, the weight fold's per-group `node_verdicts`
   * evidence and unknown-cohort `unknown_node_*` diagnostics cannot
   * show: which machines carry reliable executions and whether
   * node-attempted jobs still reach their merge, CI, cost and wall
   * evidence through the paths that produce it. `unlabeled` collects
   * verdicts whose runner row recorded no usable node label. Cells
   * sort by jobs descending then node id (`unlabeled` last on ties),
   * capped at NODE_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome's standing runner row recorded a verdict.
   */
  nodes: NodeOutcomeTally[];
  /**
   * Per-verdict tallies folded from every outcome in the retained
   * window — not just the returned page — by foldSessionPoolOutcomes
   * (src/core/router/session-pool-outcomes.ts): the session pool's
   * recorded execution verdicts (`fleet.session-pool.v1` finish rows
   * joined as `session_pool_outcome`/`session_pool_id`) aggregated
   * per recorded verdict into jobs, resolved, held and reverted
   * merges, the held-merge rate, CI first-pass rate, mean cost, mean
   * wall, the recorded empty-finish rate and the count whose finish
   * row also recorded a pool-run id — the per-verdict verdict the
   * per-job `session_pool_*=` labels, the session-lease backlog's
   * unjoined lease-expiry counts and the weight fold's per-group
   * diagnostics cannot show: whether pooled tasks whose attempt
   * completed versus lost its lease still reach their merge, CI,
   * cost and wall evidence through the paths that produce it. Cells
   * sort by jobs descending then verdict, capped at
   * SESSION_POOL_OUTCOMES_MAX_CELLS. Empty when no retained outcome's
   * standing pool finish row recorded a verdict.
   */
  session_pools: SessionPoolOutcomeTally[];
  /**
   * Per-diff-size-band tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldDiffSizeOutcomes (src/core/router/diff-size-outcomes.ts):
   * the finish row's recorded diff measurement (`diff_lines` the
   * additions-plus-deletions total, `diff_files` the changed-path
   * count) banded on the fold's fixed size ladder — `lines_0`,
   * `lines_1_99`, `lines_100_499`, `lines_500_1999`,
   * `lines_2000_plus` — plus `unmeasured` for outcomes whose probe
   * recorded the file count while the line total stayed null
   * (untracked files made it unknowable), aggregated into jobs,
   * resolved, held and reverted merges, the held-merge rate, CI
   * first-pass rate, mean cost, mean wall, the recorded empty-finish
   * rate and the mean recorded file count — the dose-response
   * verdict the weight fold's per-group `diff_*_mean` evidence, the
   * outside-PR backlogs' reverted-merge means and the tier
   * scope-budget constants alone could not answer: whether the
   * fleet's recorded change sizes track their merge, CI, cost and
   * wall evidence the way the budgets assume. Outcomes with neither
   * figure recorded join no cell. Cells present ascending on the
   * size ladder with `unmeasured` last, capped at
   * DIFF_SIZE_OUTCOMES_MAX_CELLS. Empty when no retained outcome's
   * standing finish recorded a diff measurement.
   */
  diff_sizes: DiffSizeOutcomeTally[];
  /**
   * Per-verdict tallies folded from every outcome in the retained
   * window — not just the returned page — by foldCrossReviewOutcomes
   * (src/core/router/cross-review-outcomes.ts): the standing pull
   * request's newest recorded cross-model review verdict
   * (`kind:'review'` rows joined as `cross_review` through the job's
   * standing PR claim) aggregated per verdict into jobs, resolved,
   * held and reverted merges, the held-merge rate, CI first-pass
   * rate, mean cost, mean wall, the recorded empty-finish rate and
   * `at_known` — the count whose review record carried a parseable
   * `at` timestamp, the staleness signal a consumer weighs. This is
   * the review-quality verdict the per-job `cross_review=` label,
   * the weight fold's per-group verdict counts and unknown-cohort
   * `unknown_cross_review_*` diagnostics cannot show: which
   * recorded verdicts precede held merges and first-pass CI and
   * which precede unresolved or still empty work. Cells sort by
   * jobs descending then verdict, capped at
   * CROSS_REVIEW_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome's standing PR claim carried a recorded review verdict.
   */
  cross_reviews: CrossReviewOutcomeTally[];
  /**
   * Per-(verdict, reason-code) tallies folded from every outcome in
   * the retained window — not just the returned page — by
   * foldCrossReviewReasonOutcomes
   * (src/core/router/cross-review-reason-outcomes.ts): the standing
   * pull request's newest recorded cross-model review verdict and its
   * recorded `reasons` codes (joined as `cross_review` through the
   * job's standing PR claim) aggregated per distinct (verdict, code)
   * pair into jobs, resolved, held and reverted merges, the
   * held-merge rate, CI first-pass rate, mean cost, mean wall, the
   * recorded empty-finish rate and `at_known` — the count whose
   * review record carried a parseable `at` timestamp. This is the
   * review-why verdict the per-verdict `cross_reviews` block, the
   * weight fold's per-group verdict counts and the xreview backlog's
   * outcome-free recurrence items cannot show: which recorded reason
   * codes — `incorrect-logic`, `missing-tests`, `weakens-security`,
   * `out-of-scope`, … — precede held merges and first-pass CI and
   * which precede work that never resolves or still finishes empty.
   * An outcome joins each distinct code its standing review's list
   * carries — cells overlap by design; a recorded empty list (`[]`,
   * what `failed`/`skipped` rows carry) and outcomes whose review
   * evidence stayed unrecorded (`cross_review` null, or `reasons`
   * null) join no cell. Cells sort by jobs descending then verdict
   * then code, capped at CROSS_REVIEW_REASON_OUTCOMES_MAX_CELLS.
   * Empty when no retained outcome's standing review recorded a
   * usable reason list.
   */
  cross_review_reasons: CrossReviewReasonOutcomeTally[];
  /**
   * Per-reason-code tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldMarketReasonOutcomes (src/core/router/market-reason-outcomes.ts):
   * the work market's recorded route_decision `reason_codes` (the
   * newest decision's verdict joined as `market_reasons`)
   * aggregated per distinct code into jobs, the chosen count
   * (decisions that also recorded a chosen lane), resolved, held
   * and reverted merges, the held-merge rate, CI first-pass rate,
   * mean cost, mean wall and the recorded empty-finish rate — the
   * decision-code verdict the per-job `market_reasons=[...]`
   * label, the weight fold's unknown-cohort `unknown_market_reasons`
   * diagnostic and the market-ranking backlog's unjoined recurrence
   * items cannot show: which recorded routing causes — a honored
   * hint, a capacity pick, an override cause, a hysteresis hold or
   * an unrouted verdict — precede held merges and first-pass CI,
   * which precede work that never resolves or still finishes
   * empty, and whether a capacity-driven or hysteresis-held
   * routing yields the same as a hint-honored one. An outcome
   * joins each distinct code its standing decision's list carries —
   * cells overlap by design; a recorded empty list (`[]`) and
   * outcomes whose market verdict stayed unrecorded (`null` — no
   * decision row, an unread market tail, a conflicting newest
   * timestamp) join no cell. Cells sort by jobs descending then
   * code, capped at MARKET_REASON_OUTCOMES_MAX_CELLS. Empty when
   * no retained outcome's standing decision recorded a reason code.
   */
  market_reasons: MarketReasonOutcomeTally[];
  /**
   * Per-move tallies folded from every outcome in the retained
   * window — not just the returned page — by foldMarketMoveOutcomes
   * (src/core/router/market-move-outcomes.ts): the work market's
   * recorded routing decisions (`market_preferred`/`market_lane`
   * joined from the same route_decision rows as work_class)
   * aggregated per recorded (preferred → chosen) pair into jobs,
   * resolved, held and reverted merges, the held-merge rate, CI
   * first-pass rate, mean cost, mean wall, the recorded
   * empty-finish rate, `overridden` (decisions that also recorded
   * an override reason) and the decision-vs-launch fidelity counts
   * — `landed` on the chosen lane, `diverged` onto a different
   * recorded lane, `ran_anyway` when the market routed nowhere and
   * the job still ran. This is the move-outcome verdict the
   * per-job `market_*=` labels, the weight fold's per-group reason
   * diagnostics and the unfed report's outcome-free hinted→chosen
   * pair counts cannot show: which recorded moves precede held
   * merges and first-pass CI and which precede unresolved or still
   * empty work. A recorded decision that routed nowhere tallies
   * with a null chosen half; outcomes the market never decided —
   * or whose decision recorded no verdict field at all — join no
   * cell. Cells sort by jobs descending then the recorded pair
   * with null halves first, capped at
   * MARKET_MOVE_OUTCOMES_MAX_CELLS. Empty when no retained outcome
   * carried a recorded market decision.
   */
  market_moves: MarketMoveOutcomeTally[];
  /**
   * Per-(rejected lane, reason code) tallies folded from every
   * outcome in the retained window — not just the returned page —
   * by foldMarketRejectedOutcomes
   * (src/core/router/market-reject-outcomes.ts): the work market's
   * recorded `rejected_lanes` per-lane refusal record (each entry's
   * `lane` plus its `reason_codes` — `missing_capability`,
   * `tier_unavailable`, `cost_class_exceeded`, `quota_exhausted`,
   * `saturated`, `provider_backoff`, `held`, the `unavailable`
   * verdicts, the `hysteresis_*` holds and `lower_rank`, joined as
   * `market_rejected` from the same route_decision rows as
   * work_class) aggregated per distinct recorded pair into jobs,
   * the count whose standing decision also recorded a chosen lane,
   * resolved, held and reverted merges, the held-merge rate, CI
   * first-pass rate, mean cost, mean wall and the recorded
   * empty-finish rate — the refusal-surface verdict the per-job
   * `market_rejected=[lane:code+code;...]` label, the market_moves
   * block's chosen-side pairs, the market_reasons block's
   * decision-level codes, the hint_blocks block's preferred-lane
   * claim-side codes and the unfed report's outcome-free per-lane
   * blocking counts cannot show: which lanes the market refused,
   * for which recorded causes, and whether refused-but-routed jobs
   * merge and pass CI at the same rate route-nowhere cohorts do.
   * An outcome joins once per distinct (lane, code) pair its
   * standing decision's rejection record carries — cells overlap
   * by design; a refused lane whose recorded reason list stayed
   * unrecorded (`null`) or empty (`[]`), a recorded empty
   * rejection list and outcomes whose market verdict stayed
   * unrecorded (`null`) join no cell. Cells sort by jobs
   * descending then lane then code, capped at
   * MARKET_REJECT_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome's standing decision recorded a lane refusal with a
   * usable reason code.
   */
  market_rejected: MarketRejectedOutcomeTally[];
  /**
   * Per-(signal, band) tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldMarketViewOutcomes
   * (src/core/router/market-view-outcomes.ts): the work market's
   * recorded `ranking_inputs` snapshot each route_decision row
   * carried, joined as `market_view` for the lane that actually
   * ran the job — yield_rate and empty_rate banded on the shared
   * [0, 1] quartile ladder, latency_s on the fleet's canonical
   * seconds ladder, the derived running/target utilization on a
   * saturation-aware ladder, cost_class and posture kept as the
   * recorded bounded labels — aggregated per distinct (signal,
   * band) pair into jobs, resolved, held and reverted merges, the
   * held-merge rate, CI first-pass rate, mean cost, mean wall, the
   * recorded empty-finish rate, the count of recorded figures for
   * the signal and the exact in-band mean of that figure — the
   * market-calibration verdict the per-job `market_view` label,
   * the market_moves block's chosen-side pairs, the
   * market_rejected block's refusal surface, the unfed report's
   * outcome-free per-lane blocking/utilization counts and the
   * market-ranking backlog's recurrence items cannot show: whether
   * the lane-quality and capacity readings the market sorted on at
   * decision time predict the realized merge, CI and empty
   * outcomes of the jobs that lane ran. An outcome joins once per
   * recorded view field — up to nine cells per job; outcomes with
   * `market_view` null (no resolved decision, no standing lane, a
   * lane the decision never named, or a decision without
   * ranking_inputs) and outcomes whose field stayed null for a
   * given signal join no cell for that signal. Cells present
   * signal by signal in declaration order — yield_rate,
   * empty_rate, latency_s, utilization, advisory_utilization,
   * deadline_lead_s, spend_down_projected_unused_pct, cost_class,
   * posture —
   * numeric ladders running low to steep and label cells
   * alphabetically, capped at MARKET_VIEW_OUTCOMES_MAX_CELLS.
   * Empty when no retained outcome's standing decision recorded a
   * market view for the lane that ran it.
   */
  market_views: MarketViewOutcomeTally[];
  /**
   * Per-signal-kind tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldMergeSignalOutcomes (src/core/router/merge-signal-outcomes.ts):
   * the merge queue's recorded per-PR signals (the counted
   * dimensions of the joined `merge_queue` record — `blocked`,
   * `conflict`, `check_observed`, `check_failed`,
   * `required_check_failed`, `checks_passed`, `retried`,
   * `retry_failed`, `recut`, `auto_merge_enabled` and
   * `auto_merge_disabled`) aggregated per kind into jobs, the summed
   * recorded instances of the kind (`observations` — blocker-reason
   * counts for `blocked`, row counts for the count kinds, one per
   * job for the auto-merge states), resolved, held and reverted
   * merges, the held-merge rate, CI first-pass rate, mean cost, mean
   * wall and the recorded empty-finish rate — the queue-friction
   * verdict the per-job `merge_queue=` label, the weight fold's
   * per-group `merge_queue_*_known` evidence and unknown-cohort
   * `unknown_merge_queue_*` diagnostics and the merge-latency
   * readers' per-PR delay scores cannot show: which recorded queue
   * signals — including friction recorded without any `blocked`
   * row — precede held merges, first-pass CI, reverts and
   * still-empty finishes. Cells overlap by design — one PR's queue
   * history honestly evidences several kinds (`check_failed`
   * inside `check_observed`, `required_check_failed` inside
   * `check_failed`, `retry_failed` beside `retried`, `blocked`
   * beside whichever friction the block recorded) — and the
   * auto-merge kinds record only the ledger's last toggle. The
   * signal describes the PR's whole retained queue record, not
   * necessarily the attempt that produced the outcome, so
   * merge_rate is the recorded cohort's realized yield,
   * correlation never a causal claim. Outcomes with `merge_queue`
   * null or a record carrying only untallied row kinds join no
   * cell. Cells sort by jobs descending then signal, capped at
   * MERGE_SIGNAL_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome's standing PR claim carried a recorded queue signal.
   */
  merge_signals: MergeSignalOutcomeTally[];
  /**
   * Per-duration-band tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldWallTimeOutcomes (src/core/router/wall-time-outcomes.ts):
   * the finish row's recorded run wall time (`wall_s`, the
   * seconds dispatchd's finish receipts stamp) banded on the
   * fold's fixed ladder (`secs_0_59` through `secs_7200_plus`,
   * edges grounded in the dispatcher's 300-second floor and
   * two-hour default reap cap) aggregated into jobs, resolved,
   * held and reverted merges, the held-merge rate, CI first-pass
   * rate, mean cost, mean wall and the recorded empty-finish
   * rate — the time dose-response verdict the per-job `wall_s=`
   * label, every sibling tally's `wall_s_mean` and the tier
   * scope-budget constants (files and lines, never minutes)
   * alone could not answer. Every cell member carries a recorded
   * `wall_s` by construction, so `wall_known` equals `jobs`
   * inside a cell and `wall_s_mean` is the exact in-band mean;
   * outcomes whose standing wall stayed unrecorded — never
   * finished, pre-field rows, vitals-less dialects — join no
   * cell. Cells present ascending on the duration ladder,
   * capped at WALL_TIME_OUTCOMES_MAX_CELLS. Empty when no
   * retained outcome carried a recorded wall time.
   */
  wall_times: WallTimeOutcomeTally[];
  /**
   * Per-score-band tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldPasskOutcomes (src/core/router/passk-outcomes.ts): the
   * advisory pass^k score the outcome fold joined from the
   * standing eval.lane-scores.v1 projection (`passk`, the
   * (lane, model) pair's passPowK — the offline suite's estimate
   * that all k recorded trials pass, null when the projection is
   * missing, degraded, ambiguous for the pair or carries no
   * usable score) banded on the fold's fixed ladder
   * (`score_0` — the recorded floor of zero trial passes —
   * through `score_0_75_1_00`, quartiles of the producer's [0, 1]
   * range) aggregated into jobs, the count of distinct recorded
   * (lane, model) pairs the cell's scores were looked up under
   * (`pairs` — the band's breadth: a one-pair cell is that pair's
   * models-block row re-banded, not independent fleet evidence),
   * resolved, held and reverted merges, the held-merge rate, CI
   * first-pass rate, mean cost, mean wall, the recorded
   * empty-finish rate and the mean recorded score inside the band
   * — the eval-calibration verdict the per-job `passk=` label,
   * the weight fold's per-group `passk_known`/`passk_mean`
   * evidence and lane-rank's advisory `evalScore` cannot show:
   * whether pairs
   * the eval scored high actually precede held merges and
   * first-pass CI in production. The score is a snapshot — every
   * outcome resolves against the LATEST published projection, so
   * a re-scored pair moves its whole job history bands at once;
   * the block is a standing-score calibration, never a
   * point-in-time claim. Outcomes whose standing `passk` is null
   * or outside the producer's [0, 1] range join no cell.
   * Cells present ascending on the score ladder, capped at
   * PASSK_OUTCOMES_MAX_CELLS. Empty when no retained outcome
   * carried a recorded score.
   */
  passk_bands: PasskOutcomeTally[];
  /**
   * Per-(phase, duration-band) tallies folded from every outcome in
   * the retained window — not just the returned page — by
   * foldPhaseTimesOutcomes (src/core/router/phase-times-outcomes.ts):
   * the three recorded lifecycle phase durations — `queue_wait_s`
   * (arrival → first dispatch), `publish_wait_s` (finish → publish)
   * and `ci_wall_s` (`ci_start` → `ci_complete`, the PR's checks)
   * — banded on the fold's fixed ladder (`secs_0_59` through
   * `secs_14400_plus`, the first four bands mirroring wall_times'
   * edges and the top two extending past the two-hour run cap
   * because waits legitimately outlast runs) aggregated into jobs,
   * resolved, held and reverted merges, the held-merge rate, CI
   * first-pass rate, mean cost, mean wall, the recorded
   * empty-finish rate and the mean recorded phase seconds — the
   * phase dose-response verdict the per-job `queue_wait_s=`/
   * `publish_wait_s=`/`ci_wall_s=` labels, job-latency's per-job
   * phase projection, the merge-latency readers' ttm_s evidence
   * and every sibling tally's `wall_s_mean` alone could not
   * answer. An outcome joins once per recorded phase — up to three
   * cells — and a phase figure that stayed null joins no cell for
   * that phase: the untallied remainder per phase is the
   * no-recorded-duration cohort, never guessed onto a band. Every
   * cell member carries a recorded figure for the cell's phase by
   * construction, so `wait_known` equals `jobs` inside a cell and
   * `wait_s_mean` is the exact in-band mean of that phase's
   * seconds. Cells present phase by phase in lifecycle order
   * (queue_wait, publish_wait, ci_wall), ascending on the duration
   * ladder inside each, capped at PHASE_TIME_OUTCOMES_MAX_CELLS.
   * Empty when no retained outcome carried a recorded phase
   * duration.
   */
  phase_times: PhaseTimeOutcomeTally[];
  /**
   * Per-(signal, band) tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldLaunchPostureOutcomes
   * (src/core/router/launch-posture-outcomes.ts): the dispatching
   * host's recorded memory posture at the job's last launch — the
   * `mem_free_pct`/`swap_gb` pair dispatchd's `launch` receipts
   * stamp from `mem()` and the outcome fold keeps newest-launch-
   * wins as `launch_mem_free_pct`/`launch_swap_gb` — banded on the
   * fold's fixed ladders (`pct_80_100` … `pct_0_20` headroom-first
   * quintiles of the recorded [0, 100] free percentage,
   * `gb_0_1` … `gb_64_plus` low-debt-first steps of the
   * non-negative swap figure) aggregated into jobs, resolved,
   * held and reverted merges, the held-merge rate, CI first-pass
   * rate, mean cost, mean wall, the recorded empty-finish rate and
   * the exact in-band mean of the signal's own figure — the
   * launch-pressure dose-response verdict the pair's absence from
   * every per-job line, the weight fold's unread fields and the
   * admission gate's per-tick memory-pressure/swap-growth
   * thresholds (which act with no outcome evidence behind them)
   * cannot show: whether jobs launched while the host was
   * memory-pressured or carrying swap debt merge, pass CI first
   * time and finish cheap and fast at the same rate jobs launched
   * into headroom had. The posture is host-level and
   * tick-correlated — every launch in a tick shares that tick's
   * reading — and describes the dispatching host, not the
   * executor: off-host lanes and batched members join no cell.
   * Cells present signal by signal (`mem_free_pct` then
   * `swap_gb`), each ladder calm to pressured, capped at
   * LAUNCH_POSTURE_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome carried a recorded posture figure.
   */
  launch_postures: LaunchPostureOutcomeTally[];
  /**
   * Per-throttle-class tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldPoolThrottleOutcomes
   * (src/core/router/pool-throttle-outcomes.ts): the fleet's
   * recorded slot-throttle detections — dispatchd's per-tick
   * `ratelimited()` scan's `pool` receipts folded as
   * `pool_kind`/`pool_mem_free_pct`/`pool_swap_gb` — aggregated per
   * recorded kind inside the producer's closed CLS vocabulary
   * (`credits_exhausted`, `usage_limit`, `model_capacity`,
   * `rate_limit`) into jobs, resolved, held and reverted merges,
   * the held-merge rate, CI first-pass rate, mean cost, mean wall,
   * the recorded empty-finish rate and the exact mean of each
   * recorded detection-time posture figure over its own coverage —
   * the per-class outcome verdict the per-job `pool_*=` labels,
   * the weight fold's per-group `pool_kinds` diagnostics and
   * unknown-cohort `unknown_pool_kinds` census, the sibling
   * `provider_walls` block's confirmed-hold verdicts and the
   * launch-posture block's dispatch-time bands cannot show:
   * whether scan-time throttle detections precede held merges and
   * first-pass CI at the same rate clean jobs do, and whether the
   * classes fired under host memory pressure or calm. The
   * detection is scan-time evidence, not a terminal verdict — a
   * job that recovered and merged still tallies — and the posture
   * describes the dispatching host at detection time,
   * tick-correlated like the launch readings. Cells sort by jobs
   * descending then kind, capped at POOL_THROTTLE_OUTCOMES_MAX_CELLS.
   * Empty when no retained outcome carried a recorded detection.
   */
  pool_throttles: PoolThrottleOutcomeTally[];
  /**
   * Per-(signal, band) tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldLaunchCostOutcomes
   * (src/core/router/launch-cost-outcomes.ts): the fleet's recorded
   * first-minute launch resource probe — launch-cost.jsonl's
   * fleet.launch-cost.v1 rows joined as
   * `launch_cost_status`/`launch_peak_processes`/
   * `launch_mean_cpu_pct`/`launch_peak_cpu_pct` — aggregated per
   * recorded figure on fixed ladders running calm to the feed's own
   * storm bounds (>=100 session processes, >=800% of one core) into
   * jobs, resolved, held and reverted merges, the held-merge rate,
   * CI first-pass rate, mean cost, mean wall, the recorded
   * empty-finish rate, the exact in-band mean of the signal's own
   * figure and the measured/partial coverage split — the per-band
   * outcome verdict the per-job `launch_cost_*`/`launch_*` labels,
   * the weight fold's per-group figure-mean diagnostics, the
   * launch-cost backlog feed's coverage/storm items and the
   * launch-posture block's host-level dispatch-time bands cannot
   * show: whether launches whose first minute ran process or CPU
   * storms merge, pass CI first time and finish cheap and fast at
   * the same rate launches whose first minute stayed calm did. The
   * probe covers only the first minute of the standing attempt and
   * a partial row's peaks are lower bounds, so the coverage split
   * rides every cell. Cells present signal by signal
   * (`peak_processes`, `mean_cpu_pct`, `peak_cpu_pct`), each ladder
   * calm to pressured, capped at LAUNCH_COST_OUTCOMES_MAX_CELLS.
   * Empty when no retained outcome carried a recorded probe figure.
   */
  launch_costs: LaunchCostOutcomeTally[];
  /**
   * Per-(state, findings-cohort) tallies folded from every outcome
   * in the retained window — not just the returned page — by
   * foldReviewLoadOutcomes
   * (src/core/router/review-load-outcomes.ts): the standing pull
   * request's newest recorded Devin review-gate observation
   * (`v:1` review-signals.jsonl rows joined as `review_load`
   * through the job's standing PR claim, under the review-signal
   * ledger's own health) aggregated per recorded cell into jobs,
   * resolved, held and reverted merges, the held-merge rate, CI
   * first-pass rate, mean cost, mean wall, the recorded
   * empty-finish rate and `findings_known`/`findings_mean` — the
   * exact mean recorded devin-bot item count over its own
   * coverage. This is the review-load verdict the per-job
   * `review_load=` label, the devin signals report's outcome-free
   * journal rollup, the weight fold's per-group review_load
   * evidence and the sibling cross_reviews block's verdict tally
   * cannot show: which recorded gate cohorts — refused outright,
   * fired clean, fired with findings, fired but lost the fetch —
   * precede held merges and first-pass CI and which precede
   * unresolved or still empty work. The cells are cohorts of
   * realized outcomes, never a causal claim: the observation is
   * the standing PR's newest at-or-before the merge verdict, and
   * a refused row never splits by its unrecorded
   * DevinPrReviewReason. Outcomes whose `review_load` stayed
   * unrecorded join no cell. Cells sort by jobs descending then
   * state then band, capped at REVIEW_LOAD_OUTCOMES_MAX_CELLS.
   * Empty when no retained outcome's standing PR claim carried a
   * recorded review-gate observation.
   */
  review_loads: ReviewLoadOutcomeTally[];
  /**
   * Per-(signal, band) tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldCostOutcomes
   * (src/core/router/cost-outcomes.ts): the recorded per-job cost
   * figures — `cost_usd` (jobs-row cost field, api-spend join or
   * reward costUsd), `tokens_total` (the finish row's usage
   * total), `acus` (the Devin lane's billed ACU spend) and
   * `pool_pct_used` (the reward ledger's subscription-pool
   * percentage points) — aggregated per recorded figure on each
   * signal's fixed roughly-quadrupling ladder into jobs,
   * resolved, held and reverted merges, the held-merge rate, CI
   * first-pass rate, mean cost, mean wall, the recorded
   * empty-finish rate and the exact in-band mean of the signal's
   * own figure — the per-band outcome verdict the per-job
   * `cost_usd=`/`acus=`/`tokens_total=`/`pool_pct_used=` labels,
   * the weight fold's per-group figure-mean diagnostics and
   * every sibling block's `cost_usd_mean` dependent measure
   * cannot show: whether expensive, token-heavy, ACU-burning or
   * pool-draining jobs merge, pass CI first time and finish
   * cheap and fast at the same rate cheap ones did. The four
   * units describe different billing evidence and are never
   * summed or averaged; each cell's `figure_mean` reports only
   * its own signal's unit. Cells present signal by signal
   * (`cost_usd`, `tokens_total`, `acus`, `pool_pct_used`), each
   * ladder cheap to steep, capped at COST_OUTCOMES_MAX_CELLS.
   * Empty when no retained outcome carried a recorded cost
   * figure.
   */
  costs: CostOutcomeTally[];
  /**
   * Per-lane tallies folded from every outcome in the retained
   * window — not just the returned page — by
   * foldJobCostOutcomes
   * (src/core/router/job-cost-outcomes.ts): the job-cost-model
   * ledger's recorded `modeled_cost_usd` — the subscription
   * lanes' only per-job dollar figure — aggregated per recorded
   * lane over the modeled-spend cohort (outcomes carrying both a
   * lane and a modeled_cost_usd) into jobs, mean modeled spend,
   * resolved, held and reverted merges, the held-merge rate,
   * modeled dollars per held merge (`modeled_per_merge_usd`, the
   * modeled analog of cost_per_merged_usd), CI first-pass rate,
   * mean billed cost, mean wall and the recorded empty-finish
   * rate — the per-lane modeled-cost verdict the per-job
   * `modeled_cost_usd=` label, the weight fold's per-(work_class,
   * lane) `modeled_cost_usd_mean` advisory and the `costs` block's
   * cost_usd bands (which subscription lanes never record) cannot
   * show: which executor lanes' modeled spend actually buys held
   * merges and at what modeled cost per merge. Cells sort by
   * summed modeled spend descending then lane, capped at
   * JOB_COST_OUTCOMES_MAX_CELLS. Empty when no retained outcome
   * carried a recorded modeled_cost_usd beside a lane.
   */
  job_costs: JobCostOutcomeTally[];
  /**
   * Per-lane tallies folded from every outcome in the retained
   * window — not just the returned page — by
   * foldTokenMixOutcomes
   * (src/core/router/token-mix-outcomes.ts): the finish row's
   * recorded token breakdown (`tokens_in`/`tokens_out`/
   * `tokens_cache_read`/`tokens_cache_write` beside the
   * `tokens_total` they partition) aggregated per recorded lane
   * into jobs, resolved, held and reverted merges, the
   * held-merge rate, CI first-pass rate, mean cost, mean wall,
   * the recorded empty-finish rate, `tokens_total_known`/
   * `tokens_total_mean` and `mix_known` plus the four share
   * means — fresh input, cache reads, cache writes and output as
   * fractions of the recorded total, each over `mix_known`, the
   * outcomes carrying a complete breakdown against a positive
   * total with the producer's cache-sum consistency holding.
   * This is the per-lane composition verdict the per-job
   * `tokens_total=` label, the `costs` block's tok_* volume
   * bands, every sibling tally's dependent cost measures and
   * the weight fold's per-(work_class, lane) group evidence
   * cannot show the per-lane rollup: cache reads bill at a
   * fraction of fresh input
   * on the metered lanes, so equal token totals are not equal
   * bills across executors. Lanes whose jobs recorded only the
   * total (the tokens-line meter writes no breakdown) join the
   * cell's `jobs` count with `mix_known` staying low — coverage,
   * never failure. Cells sort by jobs descending then lane,
   * capped at TOKEN_MIX_OUTCOMES_MAX_CELLS. Empty when no
   * retained outcome carried a recorded lane.
   */
  token_mix: TokenMixOutcomeTally[];
  /**
   * Per-(kind, reason) cover-link tallies folded from every
   * outcome in the retained window — not just the returned page —
   * by foldCoverOutcomes (src/core/router/cover-outcomes.ts): the
   * fleet's recorded covering-job links aggregated per kind —
   * `defer` for the standing keep-queued hold's `defer_repeat_of`
   * (`dispatch_deferred`'s duplicate-request owner and
   * `recut_admission`'s in-flight prior attempt) and `noop` for
   * the standing terminal no-op's `noop_repeat_of` (the recut
   * verdict's cited prior attempt) — and per recorded reason
   * (`unlabeled` when the verdict recorded none) into links, the
   * self-link count (`active-attempt` defers name the job
   * itself), the distinct non-self covers cited, the covers that
   * resolved inside the window versus aged out, and the known
   * covers' standing merge verdicts — open, closed unmerged,
   * held and reverted — with the held-merge rate. This is the
   * dedupe-precision verdict the per-job `defer_repeat_of=`/
   * `noop_repeat_of=` labels, the `defers` block's `covered`
   * count and the weight fold's unknown-cohort diagnostics cannot
   * show: which recorded hold and no-op reasons cite covers that
   * landed — work the verdict correctly let the cover deliver —
   * and which cite covers that closed unmerged or came back
   * reverted.
   * Cells sort by links descending then kind then reason, capped
   * at COVER_OUTCOMES_MAX_CELLS. Empty when no retained outcome's
   * standing verdict recorded a covering job.
   */
  covers: CoverOutcomeTally[];
  /**
   * Per-identity attempt-identity tallies folded from every
   * outcome in the retained window — not just the returned page —
   * by foldAttemptIdentityOutcomes
   * (src/core/router/attempt-identity-outcomes.ts): the fleet's
   * recorded claim-time identity digests aggregated per identity
   * value carried by at least two outcomes — `task` for
   * `task_hash` (the normalized task text, stable across re-cuts
   * and re-routes), `prompt` for `prompt_hash` (the whole prompt
   * file's bytes) and `rebase` for `rebase_hash` (the rebase
   * request's retry-cap key, job id normalized out) — into the
   * repeat cohort's member count, the distinct lanes and base
   * commits its members span, the members' standing merge
   * verdicts with the held-merge rate and the count of distinct
   * realized verdict classes (converged versus diverged), the
   * recorded CI/cost/wall/empty coverage, and the count of
   * members whose standing verdict is a recorded keep-queued
   * hold, terminal no-op or skip-gate decline. This is the
   * duplicate-work verdict the per-job identity fields —
   * recorded on the outcome but never displayed — and the
   * cover/defer/skip verdict tallies cannot show: which recorded
   * task, prompt and rebase identities ran more than once and
   * whether the repeats converged.
   * Cells sort by members descending then kind then identity,
   * capped at ATTEMPT_IDENTITY_OUTCOMES_MAX_CELLS. Empty when no
   * retained outcome's recorded identity value repeated.
   */
  attempt_identities: AttemptIdentityOutcomeTally[];
  /**
   * Per-(trigger, lane, target) tallies folded from every outcome
   * in the retained window — not just the returned page — by
   * foldHandoffOutcomes
   * (src/core/router/handoff-outcomes.ts): the fleet's recorded
   * session-handoff advisories (`session_handoff_advisory` rows —
   * `rate-limit` run-death receipts from the jobs ledger naming
   * the walled lane, `quota-exhausted` zero-quota receipts from
   * the work-market ledger carrying the market's chosen target)
   * joined as `handoff_trigger`/`handoff_lane`/`handoff_target`
   * aggregated per recorded triple — null halves included — into
   * jobs, resolved, held and reverted merges, the held-merge
   * rate, CI first-pass rate, mean cost, mean wall, the recorded
   * empty-finish rate and the advisory-target fidelity counts
   * (`landed` on the recorded target, `diverged` onto a different
   * recorded lane, both zero when the advisory recorded no
   * target). This is the per-advisory outcome verdict the per-job
   * `handoff_*=` labels, the weight fold's per-group
   * `handoff_known`/`handoff_triggers` diagnostics and
   * unknown-cohort `unknown_handoffs` census, the session-failover
   * backlog's unjoined recurrence items and the sibling
   * `provider_walls` block's confirmed-hold verdicts cannot show:
   * which recorded handoffs precede held merges and first-pass
   * CI, which precede work that never resolves or still finishes
   * empty, and whether the market's recorded reroute targets are
   * where advised jobs actually ran. Cells sort by jobs
   * descending then trigger then lane then target, capped at
   * HANDOFF_OUTCOMES_MAX_CELLS. Empty when no retained outcome's
   * standing advisory recorded a handoff verdict.
   */
  handoffs: HandoffOutcomeTally[];
  /**
   * Per-class tallies folded from every outcome in the retained
   * window — not just the returned page — by
   * foldFailureClassOutcomes
   * (src/core/router/failure-class-outcomes.ts): the job's
   * standing recorded failure classification aggregated per
   * class — the finish row's `failure_class`/`failure_reason`/
   * `pool_error` label or a `launch_failed` give_up row's
   * `reason`, whichever recognized row stood newest in the
   * retained window — into jobs, resolved, held and reverted
   * merges, the held-merge rate, CI first-pass rate, mean cost,
   * mean wall and the recorded empty-finish rate. This is the
   * transient-versus-terminal failure verdict the per-job
   * `failure_class=` label, the `launch_failures` block's
   * launch-receipt view (every classified launch death with its
   * retry depth, blind to run-side finish classifications) and
   * the weight fold's unknown-cohort `unknown_failure_classes`
   * diagnostic cannot show: which recorded failure causes
   * precede held merges and first-pass CI — failures a retry
   * recovered — and which precede work that never resolves or
   * still finishes empty. The classification is attempt evidence,
   * not a terminal verdict: it stays recorded after a later
   * attempt succeeds, so a job that failed, retried and merged
   * still tallies and `merge_rate` is the recorded-failure
   * cohort's realized yield — correlation, never a causal claim.
   * Cells sort by jobs descending then class, capped at
   * FAILURE_CLASS_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome carried a recorded failure classification.
   */
  failure_classes: FailureClassOutcomeTally[];
  /**
   * Per-empty-class tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldEmptyClassOutcomes
   * (src/core/router/empty-class-outcomes.ts): the finish row's
   * recorded empty-diff classification (dispatchd's
   * `classify_empty` verdict joined as `empty_class` — `no_diff`
   * clean-exit no-op, `error` nonzero-exit/pool-error
   * infrastructure share, `unknown` no-recorded-exit capture gap)
   * aggregated per class into jobs, resolved, held and reverted
   * merges, the held-merge rate, CI first-pass rate, mean cost,
   * mean wall and the recorded empty-finish rate — the
   * classifier verdict the per-job `empty_class=` label, the
   * weight fold's unknown-cohort `unknown_empty_classes`
   * diagnostic, the sibling `empty_tags` block's post-hoc WHY
   * tag and the dispatcher's per-lane 24h `empty_error_rate`
   * rollup cannot show joined to realized outcomes. The
   * classification is episode evidence — a job classified
   * `error` that retried into a merge still tallies — so
   * merge_rate is the classified-episode cohort's realized
   * yield, never a causal claim. Cells sort by jobs descending
   * then class, capped at EMPTY_CLASS_OUTCOMES_MAX_CELLS. Empty
   * when no retained outcome carried a recorded empty-diff
   * classification.
   */
  empty_classes: EmptyClassOutcomeTally[];
  /**
   * Per-sublane tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldSublaneOutcomes
   * (src/core/router/sublane-outcomes.ts): the dispatch-stamped
   * sublane label (dispatchd's `SUBLANE claude:fable` broker-share
   * marker joined as `sublane` — `fable` today, whatever bounded
   * label a producer records tomorrow) aggregated per recorded
   * word into jobs, resolved, held and reverted merges, the
   * held-merge rate, CI first-pass rate, mean cost, mean wall
   * and the recorded empty-finish rate — the broker-share
   * cohort's realized yield the per-job `sublane=` label,
   * lane-auto-score's deliberate model-cell exclusion (a
   * broker-share pick's `model` is the lane's launch label,
   * not the model that ran) and the per-lane tallies cannot
   * show: which recorded sublane shares precede held merges
   * and first-pass CI at what cost and wall, and which precede
   * work that never resolves or still finishes empty. The
   * cohort is episode evidence — a job whose sublane label was
   * stamped on one attempt still tallies after a later
   * unlabeled attempt resolves it — so merge_rate is the
   * recorded-sublane cohort's realized yield, never a causal
   * claim. Cells sort by jobs descending then sublane, capped
   * at SUBLANE_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome carried a recorded sublane.
   */
  sublanes: SublaneOutcomeTally[];
  /**
   * Per-override-reason tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldLaneOverrideOutcomes
   * (src/core/router/lane-override-outcomes.ts): the dispatch
   * claim's recorded lane-override verdict (the newest
   * `claim`/`batch_claim` row's `lane_override` — the market's
   * `resource_fit`/`unknown_preference`/`preferred_lane_fallback`
   * chooser reasons on solo claims, `batch_session` when a batch
   * member moved lanes with its session) aggregated per recorded
   * reason into jobs, the `hinted` coverage count of claims that
   * also recorded the lane they left, resolved, held and reverted
   * merges, the held-merge rate, CI first-pass rate, mean cost,
   * mean wall and the recorded empty-finish rate — the
   * claim-side override cohort's realized yield the per-job
   * `lane_override=`/`lane_hint=` labels, the weight fold's
   * per-(work_class, lane) `lane_overrides_known`/
   * `lane_override_reasons` group diagnostics (known cohort only),
   * `phm fleet unfed`'s outcome-free override counts and the
   * market-side `market_moves`/`market_reasons` decision tallies
   * cannot show: which recorded override reasons precede held
   * merges and first-pass CI at what cost and wall, and which
   * precede work that never resolves or still finishes empty. The
   * claim row is the launch record — a later hysteresis release,
   * batch move or lane change can legitimately diverge from the
   * market's pick — so merge_rate is the overridden cohort's
   * realized yield, correlation never a causal claim. Cells sort
   * by jobs descending then reason, capped at
   * LANE_OVERRIDE_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome's newest claim recorded a lane override.
   */
  lane_overrides: LaneOverrideOutcomeTally[];
  /**
   * Per-(lane_hint → lane) tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldClaimMoveOutcomes
   * (src/core/router/claim-move-outcomes.ts): the dispatch claim's
   * recorded lane moves (the newest `claim`/`batch_claim` row's
   * `lane_hint`/`lane_override` pair — the market's
   * `resource_fit`/`unknown_preference`/`preferred_lane_fallback`
   * chooser verdicts on solo claims, `batch_session` when a batch
   * member moved lanes with its session) aggregated per recorded
   * pair into jobs, resolved, held and reverted merges, the
   * held-merge rate, CI first-pass rate, mean cost, mean wall, the
   * recorded empty-finish rate, a nested `reasons` tally of the
   * cell's recorded override codes, and the launch-vs-decision
   * fidelity counts — `market_matched` when the claim's recorded
   * pair equals the market's newest recorded
   * (market_preferred → market_lane) pair, `market_diverged` when
   * the fully recorded pairs differ. This is the launch-move
   * verdict the per-job `lane_hint=`/`lane_override=` labels, the
   * lane_overrides block's per-reason rollup, the hint_blocks
   * block's per-code rollup, the weight fold's per-group
   * lane_overrides_known/lane_override_reasons diagnostics,
   * `phm fleet unfed`'s outcome-free override counts and the
   * market-side `market_moves` decision tallies cannot show: which
   * recorded lane pairs the fleet actually moved work across, and
   * which of those moves precede held merges and first-pass CI at
   * what cost and wall. An outcome joins a cell when its standing
   * claim recorded a lane override — `lane_override` non-null,
   * the same cohort the lane_overrides fold keys on; a later
   * on-hint claim clears the pair and rows of every other event
   * leave it alone. The untallied remainder is the
   * on-hint-or-unrecorded cohort — claims that ran on their hint,
   * claims whose rows aged out of the tail and jobs that never
   * recorded a claim — never guessed onto a pair. Cells sort by
   * jobs descending then the recorded pair with null halves
   * first, capped at CLAIM_MOVE_OUTCOMES_MAX_CELLS. Empty when no
   * retained outcome's newest claim recorded a lane override.
   */
  claim_moves: ClaimMoveOutcomeTally[];
  /**
   * Per-(queue_reroute_from → queue_reroute_to) tallies folded from
   * every outcome in the retained window — not just the returned
   * page — by foldQueueRerouteOutcomes
   * (src/core/router/queue-reroute-outcomes.ts): the Leader's
   * recorded queue re-routes (the newest `queue_reroute` row's
   * `preferred_lane`/`target_lane` pair — the
   * routeExpiringCapacity pass's ready.tsv re-hint toward the lane
   * whose included quota or reset bank expires soonest) aggregated
   * per recorded pair into jobs, resolved, held and reverted
   * merges, the held-merge rate, CI first-pass rate, mean cost,
   * mean wall, the recorded empty-finish rate, a nested `reasons`
   * tally of the cell's recorded reason codes
   * (`resource_plan_under_target` plus the expiring-allowance
   * verdict) and the re-hint fidelity counts — `landed` when the
   * standing claim lane equals the receipt's target, `diverged`
   * on a different recorded lane, `ran_from` when the job ran on
   * the lane it was moved off. This is the expiring-quota re-hint
   * cohort's realized yield the per-job `queue_reroute_*` labels,
   * the market-side `market_moves` decision tallies and the
   * claim-side `claim_moves` launch-move tallies cannot show:
   * which recorded re-hints precede held merges and first-pass CI
   * at what cost and wall, and whether jobs actually ran where
   * the re-hint pointed. An outcome joins a cell when any
   * queue_reroute_* field recorded a value — the receipt is
   * atomic, so a real join always carries the target half; the
   * untallied remainder is the never-rerouted cohort — jobs the
   * Leader never re-hinted, receipts that aged out of the tail
   * and an unread market ledger — never guessed onto a pair.
   * Cells sort by jobs descending then the recorded pair with
   * null halves first, capped at
   * QUEUE_REROUTE_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome's newest receipt recorded a queue re-route.
   */
  queue_reroutes: QueueRerouteOutcomeTally[];
  /**
   * Per-exit-class tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldExitCodeOutcomes
   * (src/core/router/exit-code-outcomes.ts): the finish row's
   * recorded run exit status (`o.exit_code`, newest explicit row
   * wins) aggregated per derived class — `zero` the recorded
   * clean exit, `timeout` the recorded 124 max-runtime kill
   * verdict, `signal` a recorded negative value or shell 128+n
   * status, `nonzero` every other recorded nonzero status — into
   * jobs, resolved, held and reverted merges, the held-merge
   * rate, CI first-pass rate, mean cost, mean wall and the
   * recorded empty-finish rate — the run-status dose verdict the
   * per-job `exit_code=` label, the weight fold's
   * `unknown_nonzero_exit` unknown-cohort count, the
   * empty_class/failure_reason empty-only coverage, the
   * devin-pool-only failure_class and session-lifecycle's
   * abandoned mapping cannot show: whether timeout-killed,
   * signal-killed and error-exit runs still reach their merge,
   * CI, cost and wall evidence through the paths that produce
   * it. The class is the recorded shape only — outcomes whose
   * standing exit status stayed null join no cell, the
   * untallied remainder is the no-recorded-exit cohort, never
   * guessed onto a class. Cells sort by jobs descending then
   * class, capped at EXIT_CODE_OUTCOMES_MAX_CELLS. Empty when no
   * retained outcome recorded an exit status.
   */
  exit_codes: ExitCodeOutcomeTally[];
  /**
   * Per-merge-queue-blocker-reason tallies folded from every outcome
   * in the retained window — not just the returned page — by
   * foldMergeQueueReasonOutcomes
   * (src/core/router/merge-queue-reason-outcomes.ts): the merge
   * queue's recorded per-PR `blocked` reasons (the merge-events
   * ledger's closed `required_checks`/`review`/`conflict`/`queue`/
   * `other` vocabulary, joined through the job's standing canonical
   * PR claim) tallied per distinct reason an outcome's
   * `merge_queue.blocked_reasons` carries into jobs, resolved, held
   * and reverted merges, the held-merge rate, CI first-pass rate,
   * mean cost, mean wall, the recorded empty-finish rate and the
   * count of blocked jobs that also recorded conflict, check-failure,
   * retry or recut friction — the queue-friction verdict the per-job
   * `merge_queue=` label, the weight fold's per-group
   * `merge_queue_blocked_reasons` diagnostic and the merge-wait /
   * merge-latency readers' unjoined counts cannot show: which
   * recorded merge-queue blockers precede held merges and first-pass
   * CI, which precede work that never resolves, and whether blocked
   * PRs carried other queue friction. A blocked PR that later merged
   * still tallies — `merge_rate` is the blocked cohort's realized
   * yield, correlation never a causal claim. Cells sort by jobs
   * descending then reason, capped at
   * MERGE_QUEUE_REASON_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome's standing PR recorded a merge-queue block — including
   * when the merge-events ledger was not read, which leaves every
   * `merge_queue` null (merge_events_state reports the coverage).
   */
  merge_queue_reasons: MergeQueueReasonOutcomeTally[];
  /**
   * Per-usage-capture-gap tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldUsageGapOutcomes (src/core/router/usage-gap-outcomes.ts):
   * the finish row's recorded `usage_missing` label (dispatchd's
   * job_usage capture-gap vocabulary — devin-session-db-missing,
   * devin-session-db-unreadable, devin-no-session-for-worktree,
   * devin-usage-incomplete, devin-usage-not-reported,
   * claude-usage-incomplete, claude-result-not-in-log,
   * tokens-line-not-in-log, plus whatever bounded label a producer
   * writes) tallied per recorded reason — jobs, the count still
   * carrying recorded usage evidence beside the standing label
   * (`usage_known`: tokens_total or acus non-null — a recovered
   * capture or a lane billing ACUs without token totals), resolved,
   * held and reverted merges, the held-merge rate, CI first-pass
   * rate, mean cost, mean wall and the recorded empty-finish rate —
   * the capture-gap outcome verdict the per-job `usage_missing`
   * field (JSON only), the weight fold's usage coverage tallies and
   * the usage-gap backlog's recurrence items without outcome joins
   * cannot show: which recorded usage-capture gaps precede held
   * merges and first-pass CI, which precede work that never
   * resolves, and whether a gap marks a pure metrics blind spot or
   * a symptom of runs that were already failing. The label is the
   * job's newest recorded gap — a finish that later captured usage
   * never erases it — so cells count gap-episode cohorts, not jobs
   * still dark at their last finish. Cells sort by jobs descending
   * then reason, capped at USAGE_GAP_OUTCOMES_MAX_CELLS. Empty when
   * no retained outcome carried a recorded usage_missing label.
   */
  usage_gaps: UsageGapOutcomeTally[];
  /**
   * Per-usage-provenance tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldUsageProvenanceOutcomes
   * (src/core/router/usage-provenance-outcomes.ts): the finish
   * row's recorded usage provenance labels aggregated per recorded
   * (kind, label) — `source` for a `usage_source` measurement path
   * (`devin-sessions-db`, `claude-result-json`, `tokens-line`),
   * `missing` for a `usage_missing` capture-gap reason — into jobs,
   * the `tokens_known` capture-success count (members with a
   * recorded `tokens_total`), resolved, held and reverted merges,
   * the held-merge rate, CI first-pass rate, mean cost, mean wall
   * and the recorded empty-finish rate — the capture-completeness
   * verdict the weight fold's `usage_missing`/`usage_sources`
   * top-label diagnostics (raw counts joined to no outcome
   * evidence) and the token-mix/cost blocks' measured figures
   * cannot show: which recorded provenance labels precede held
   * merges and first-pass CI at what cost and wall, which precede
   * work that never resolves or still finishes empty, and whether
   * a `missing` cohort still recorded a token total through
   * another attempt or the Devin lane's tokens-line fallback. An
   * outcome carrying both labels joins one cell of each kind —
   * the Devin lane records `devin-sessions-db` source and
   * `devin-usage-incomplete` missing on the same finish when ACUs
   * land but token metrics do not — so the cells are independent
   * evidence like the cost fold's per-signal bands, never a
   * partition. Cells sort by jobs descending, then kind
   * (`missing` before `source`), then label, capped at
   * USAGE_PROVENANCE_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome carried a recorded usage provenance label.
   */
  usage_provenance: UsageProvenanceOutcomeTally[];
  /**
   * Per-verdict tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldEmptyVerdicts
   * (src/core/router/empty-verdict-outcomes.ts): the fleet's
   * recorded finish productivity verdict (the newest finish
   * row's `empty` — `true` when the finished worktree held no
   * publishable diff, `false` when it held one) aggregated per
   * recorded verdict into `empty` and `produced` cells of jobs,
   * resolved, held and reverted merges, the held-merge rate, CI
   * first-pass rate, mean cost, mean wall and the recorded
   * diff-size means — the cohort-level realized-yield split the
   * per-job `empty=` label, every per-group tally's
   * `empty_known`/`empty_rate` figure (each answers "of THIS
   * group's jobs, how many finished empty" inside its own
   * cell), the empty_class/empty_tag cause folds and
   * `phm fleet empties`' cause grouping cannot show: of the
   * jobs whose finish recorded a diff versus those whose
   * finish recorded none, what did each cohort realize.
   * Merge and outcome evidence lands independently of the
   * finish verdict, so a cell's merge_rate is the recorded
   * cohort's realized yield, correlation never a causal claim.
   * An outcome whose finish rows never recorded `empty` joins
   * no cell — missing evidence is not a third verdict. Cells
   * sort by jobs descending then verdict, capped at
   * EMPTY_VERDICT_OUTCOMES_MAX_CELLS. Empty when no retained
   * outcome recorded the finish verdict.
   */
  empty_verdicts: EmptyVerdictTally[];
  /**
   * Per-incident-state tallies folded from every outcome in the
   * retained window — not just the returned page — by
   * foldRedMasterOutcomes
   * (src/core/router/red-master-outcomes.ts): the merge pipeline's
   * recorded red-default-branch incident on each job's standing PR
   * (the red_master join — proof the merge landed and observably
   * broke main) aggregated per recorded incident state into
   * `unresolved` (no fix span recorded at the report cutoff,
   * including a fix that landed after it) and `fixed` (the journal
   * recorded the detection→fix span) cells of jobs, resolved,
   * held and reverted merges, the held-merge rate, CI first-pass
   * rate, mean cost, mean wall, the recorded empty-finish rate and
   * the mean recorded minutes_to_fix — the culprit-cohort verdict
   * the per-job red_master= label, the weight fold's per-group
   * red_master_known/red_master_unresolved/
   * red_master_minutes_to_fix_mean diagnostics and the
   * merge-bisect backlog's outcome-free fix queueing cannot show:
   * of the merges that broke the default branch, what did each
   * incident-state cohort realize. Merge and outcome evidence
   * lands independently of the incident, so a cell's merge_rate
   * is the recorded cohort's realized yield, correlation never a
   * causal claim. An outcome whose standing PR was never a
   * recorded culprit joins no cell — missing evidence is not an
   * incident. Cells sort by jobs descending then state, capped at
   * RED_MASTER_OUTCOMES_MAX_CELLS. Empty when no retained outcome
   * carried a recorded red-master incident.
   */
  red_masters: RedMasterOutcomeTally[];
}

/** Wraps the core fold in the command's report shape; the page is the newest `limit` rows. */
export function buildRouterOutcomesReport(read: RouterOutcomeRead, limit: number): RouterOutcomesReport {
  const page = read.outcomes.slice(-limit).reverse();
  return {
    schema: 'router.outcomes.v1',
    state: read.state,
    path: read.path,
    eval_state: read.eval_state,
    spend_state: read.spend_state,
    spend_truncated: read.spend_truncated,
    market_state: read.market_state,
    market_truncated: read.market_truncated,
    empty_tag_state: read.empty_tag_state,
    empty_tag_truncated: read.empty_tag_truncated,
    dupcheck_state: read.dupcheck_state,
    dupcheck_truncated: read.dupcheck_truncated,
    merge_events_state: read.merge_events_state,
    merge_events_truncated: read.merge_events_truncated,
    red_master_state: read.red_master_state,
    red_master_truncated: read.red_master_truncated,
    revert_ledger_state: read.revert_ledger_state,
    authority_state: read.authority_state,
    reward_state: read.reward_state,
    reward_truncated: read.reward_truncated,
    launch_cost_state: read.launch_cost_state,
    launch_cost_truncated: read.launch_cost_truncated,
    cross_review_state: read.cross_review_state,
    cross_review_truncated: read.cross_review_truncated,
    review_signal_state: read.review_signal_state,
    review_signal_truncated: read.review_signal_truncated,
    job_cost_state: read.job_cost_state,
    job_cost_truncated: read.job_cost_truncated,
    total: read.outcomes.length,
    returned: page.length,
    limit,
    malformed_rows: read.malformed_rows,
    unattached_rows: read.unattached_rows,
    ambiguous_urls: read.ambiguous_urls,
    session_rows: read.session_rows,
    truncated: read.truncated,
    outcomes: page,
    arms: foldExperimentArms(read.outcomes),
    models: foldModelOutcomes(read.outcomes),
    lanes: foldLaneOutcomes(read.outcomes),
    tiers: foldTierOutcomes(read.outcomes),
    repos: foldRepoOutcomes(read.outcomes),
    classes: foldWorkClassOutcomes(read.outcomes),
    publishes: foldPublishOutcomes(read.outcomes),
    batch_sizes: foldBatchSizeOutcomes(read.outcomes),
    launch_failures: foldLaunchFailureOutcomes(read.outcomes),
    areas: foldBatchAreaOutcomes(read.outcomes),
    empty_tags: foldEmptyTagOutcomes(read.outcomes),
    provider_walls: foldProviderWallOutcomes(read.outcomes),
    defers: foldDeferOutcomes(read.outcomes),
    skip_declines: foldSkipDeclineOutcomes(read.outcomes),
    noops: foldNoopOutcomes(read.outcomes),
    task_outcomes: foldTaskOutcomeOutcomes(read.outcomes),
    hint_blocks: foldHintBlockOutcomes(read.outcomes),
    recoveries: foldRecoveryOutcomes(read.outcomes),
    nodes: foldNodeOutcomes(read.outcomes),
    session_pools: foldSessionPoolOutcomes(read.outcomes),
    diff_sizes: foldDiffSizeOutcomes(read.outcomes),
    cross_reviews: foldCrossReviewOutcomes(read.outcomes),
    cross_review_reasons: foldCrossReviewReasonOutcomes(read.outcomes),
    market_reasons: foldMarketReasonOutcomes(read.outcomes),
    market_moves: foldMarketMoveOutcomes(read.outcomes),
    market_rejected: foldMarketRejectedOutcomes(read.outcomes),
    market_views: foldMarketViewOutcomes(read.outcomes),
    merge_signals: foldMergeSignalOutcomes(read.outcomes),
    wall_times: foldWallTimeOutcomes(read.outcomes),
    passk_bands: foldPasskOutcomes(read.outcomes),
    phase_times: foldPhaseTimesOutcomes(read.outcomes),
    launch_postures: foldLaunchPostureOutcomes(read.outcomes),
    pool_throttles: foldPoolThrottleOutcomes(read.outcomes),
    launch_costs: foldLaunchCostOutcomes(read.outcomes),
    review_loads: foldReviewLoadOutcomes(read.outcomes),
    costs: foldCostOutcomes(read.outcomes),
    job_costs: foldJobCostOutcomes(read.outcomes),
    token_mix: foldTokenMixOutcomes(read.outcomes),
    covers: foldCoverOutcomes(read.outcomes),
    attempt_identities: foldAttemptIdentityOutcomes(read.outcomes),
    handoffs: foldHandoffOutcomes(read.outcomes),
    failure_classes: foldFailureClassOutcomes(read.outcomes),
    empty_classes: foldEmptyClassOutcomes(read.outcomes),
    sublanes: foldSublaneOutcomes(read.outcomes),
    lane_overrides: foldLaneOverrideOutcomes(read.outcomes),
    claim_moves: foldClaimMoveOutcomes(read.outcomes),
    queue_reroutes: foldQueueRerouteOutcomes(read.outcomes),
    exit_codes: foldExitCodeOutcomes(read.outcomes),
    merge_queue_reasons: foldMergeQueueReasonOutcomes(read.outcomes),
    usage_gaps: foldUsageGapOutcomes(read.outcomes),
    usage_provenance: foldUsageProvenanceOutcomes(read.outcomes),
    empty_verdicts: foldEmptyVerdicts(read.outcomes),
    red_masters: foldRedMasterOutcomes(read.outcomes),
  };
}

const text = (value: string | number | boolean | null): string => (value === null ? 'unknown' : String(value));

function armLine(a: ExperimentArmTally): string {
  return [
    `ab=${text(a.ab)}`, `arm=${text(a.arm)}`,
    `jobs=${a.jobs}`, `resolved=${a.resolved}`, `held=${a.held}`, `reverted=${a.reverted}`,
    `merge_rate=${text(a.merge_rate)}`,
    `ci_first_pass=${a.ci_first_pass_rate === null ? 'unknown' : `${a.ci_first_pass_rate} (${a.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(a.cost_usd_mean)}`,
    `wall_s_mean=${text(a.wall_s_mean)}`,
    `launch_fail=${text(a.launch_fail_rate)} (${a.launch_fail_known} receipts)`,
    `launch_retry=${text(a.launch_retry_rate)} (${a.launch_retried} retried, ${a.launch_gave_up} gave_up)`,
    `launch_attempt_mean=${a.launch_attempt_mean === null ? 'unknown' : `${a.launch_attempt_mean} (${a.launch_attempt_known} known)`}`,
    `revert_rate=${a.revert_rate === null ? 'unknown' : `${a.revert_rate} (${a.reverted}/${a.resolved})`}`,
  ].join(' ');
}

function modelLine(m: ModelOutcomeTally): string {
  return [
    `lane=${text(m.lane)}`, `model=${text(m.model)}`,
    `jobs=${m.jobs}`, `resolved=${m.resolved}`, `held=${m.held}`, `reverted=${m.reverted}`,
    `merge_rate=${text(m.merge_rate)}`,
    `ci_first_pass=${m.ci_first_pass_rate === null ? 'unknown' : `${m.ci_first_pass_rate} (${m.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(m.cost_usd_mean)}`,
    `wall_s_mean=${text(m.wall_s_mean)}`,
  ].join(' ');
}

function laneLine(l: LaneOutcomeTally): string {
  return [
    `lane=${text(l.lane)}`,
    `jobs=${l.jobs}`, `resolved=${l.resolved}`, `held=${l.held}`, `reverted=${l.reverted}`,
    `merge_rate=${text(l.merge_rate)}`,
    `ci_first_pass=${l.ci_first_pass_rate === null ? 'unknown' : `${l.ci_first_pass_rate} (${l.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(l.cost_usd_mean)}`,
    `wall_s_mean=${text(l.wall_s_mean)}`,
    `ttm_s_mean=${text(l.ttm_s_mean)}`,
    `empty=${l.empty_rate === null ? 'unknown' : `${l.empty_rate} (${l.empty_known} known)`}`,
    `mq_known=${l.mq_known}`,
    ...(l.mq_known > 0 ? [
      `mq_blocked=${l.mq_blocked}`, `mq_check_failures=${l.mq_check_failures}`,
      `mq_required_check_failures=${l.mq_required_check_failures}`, `mq_checks_passed=${l.mq_checks_passed}`,
      `mq_conflicts=${l.mq_conflicts}`, `mq_retries=${l.mq_retries}`, `mq_recuts=${l.mq_recuts}`,
    ] : []),
  ].join(' ');
}

function tierLine(t: TierOutcomeTally): string {
  return [
    `tier=${text(t.tier)}`,
    `jobs=${t.jobs}`, `resolved=${t.resolved}`, `held=${t.held}`, `reverted=${t.reverted}`,
    `merge_rate=${text(t.merge_rate)}`,
    `ci_first_pass=${t.ci_first_pass_rate === null ? 'unknown' : `${t.ci_first_pass_rate} (${t.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(t.cost_usd_mean)}`,
    `wall_s_mean=${text(t.wall_s_mean)}`,
    `empty=${t.empty_rate === null ? 'unknown' : `${t.empty_rate} (${t.empty_known} known)`}`,
  ].join(' ');
}

function repoLine(r: RepoOutcomeTally): string {
  return [
    `repo=${text(r.repo)}`,
    `jobs=${r.jobs}`, `resolved=${r.resolved}`, `held=${r.held}`, `reverted=${r.reverted}`,
    `merge_rate=${text(r.merge_rate)}`,
    `ci_first_pass=${r.ci_first_pass_rate === null ? 'unknown' : `${r.ci_first_pass_rate} (${r.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(r.cost_usd_mean)}`,
    `wall_s_mean=${text(r.wall_s_mean)}`,
    `empty=${r.empty_rate === null ? 'unknown' : `${r.empty_rate} (${r.empty_known} known)`}`,
  ].join(' ');
}

function classLine(c: WorkClassOutcomeTally): string {
  return [
    `work_class=${text(c.work_class)}`,
    `jobs=${c.jobs}`, `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
  ].join(' ');
}

function publishLine(p: PublishOutcomeTally): string {
  return [
    `publish_class=${text(p.publish_class)}`,
    `jobs=${p.jobs}`, `resolved=${p.resolved}`, `held=${p.held}`, `reverted=${p.reverted}`,
    `merge_rate=${text(p.merge_rate)}`,
    `ci_first_pass=${p.ci_first_pass_rate === null ? 'unknown' : `${p.ci_first_pass_rate} (${p.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(p.cost_usd_mean)}`,
    `wall_s_mean=${text(p.wall_s_mean)}`,
    `empty=${p.empty_rate === null ? 'unknown' : `${p.empty_rate} (${p.empty_known} known)`}`,
    `inferred=${p.inferred}`,
  ].join(' ');
}

function batchSizeLine(b: BatchSizeOutcomeTally): string {
  return [
    `batch_size=${b.batch_size}`,
    `jobs=${b.jobs}`, `resolved=${b.resolved}`, `held=${b.held}`, `reverted=${b.reverted}`,
    `merge_rate=${text(b.merge_rate)}`,
    `ci_first_pass=${b.ci_first_pass_rate === null ? 'unknown' : `${b.ci_first_pass_rate} (${b.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(b.cost_usd_mean)}`,
    `wall_s_mean=${text(b.wall_s_mean)}`,
    `empty=${b.empty_rate === null ? 'unknown' : `${b.empty_rate} (${b.empty_known} known)`}`,
  ].join(' ');
}

function launchFailureLine(l: LaunchFailureOutcomeTally): string {
  return [
    `reason=${text(l.reason)}`,
    `jobs=${l.jobs}`, `gave_up=${l.gave_up}`, `retried=${l.retried}`,
    `permanent=${l.permanent}`, `retryable=${l.retryable}`,
    `attempt_mean=${text(l.attempt_mean)}`,
    `resolved=${l.resolved}`, `held=${l.held}`, `reverted=${l.reverted}`,
    `merge_rate=${text(l.merge_rate)}`,
    `ci_first_pass=${l.ci_first_pass_rate === null ? 'unknown' : `${l.ci_first_pass_rate} (${l.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(l.cost_usd_mean)}`,
    `wall_s_mean=${text(l.wall_s_mean)}`,
    `empty=${l.empty_rate === null ? 'unknown' : `${l.empty_rate} (${l.empty_known} known)`}`,
  ].join(' ');
}

function areaLine(a: BatchAreaOutcomeTally): string {
  return [
    `area=${text(a.area)}`,
    `jobs=${a.jobs}`, `resolved=${a.resolved}`, `held=${a.held}`, `reverted=${a.reverted}`,
    `merge_rate=${text(a.merge_rate)}`,
    `ci_first_pass=${a.ci_first_pass_rate === null ? 'unknown' : `${a.ci_first_pass_rate} (${a.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(a.cost_usd_mean)}`,
    `wall_s_mean=${text(a.wall_s_mean)}`,
    `empty=${a.empty_rate === null ? 'unknown' : `${a.empty_rate} (${a.empty_known} known)`}`,
    `task_outcome=${a.task_known === 0 ? 'unknown' : `done:${a.task_done},skipped:${a.task_skipped},failed:${a.task_failed},deferred:${a.task_deferred},unreported:${a.task_unreported} (${a.task_known} known)`}`,
  ].join(' ');
}

function emptyTagLine(t: EmptyTagOutcomeTally): string {
  return [
    `empty_tag=${text(t.tag)}`,
    `jobs=${t.jobs}`, `resolved=${t.resolved}`, `held=${t.held}`, `reverted=${t.reverted}`,
    `merge_rate=${text(t.merge_rate)}`,
    `ci_first_pass=${t.ci_first_pass_rate === null ? 'unknown' : `${t.ci_first_pass_rate} (${t.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(t.cost_usd_mean)}`,
    `wall_s_mean=${text(t.wall_s_mean)}`,
    `empty=${t.empty_rate === null ? 'unknown' : `${t.empty_rate} (${t.empty_known} known)`}`,
  ].join(' ');
}

function providerWallLine(w: ProviderWallOutcomeTally): string {
  return [
    `provider_wall_trigger=${text(w.trigger)}`, `provider_wall_pattern=${w.pattern}`,
    `jobs=${w.jobs}`, `resolved=${w.resolved}`, `held=${w.held}`, `reverted=${w.reverted}`,
    `merge_rate=${text(w.merge_rate)}`,
    `ci_first_pass=${w.ci_first_pass_rate === null ? 'unknown' : `${w.ci_first_pass_rate} (${w.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(w.cost_usd_mean)}`,
    `wall_s_mean=${text(w.wall_s_mean)}`,
    `empty=${w.empty_rate === null ? 'unknown' : `${w.empty_rate} (${w.empty_known} known)`}`,
    `lane_known=${w.lane_known}`,
  ].join(' ');
}

function deferLine(d: DeferOutcomeTally): string {
  return [
    `defer_reason=${text(d.reason)}`,
    `jobs=${d.jobs}`, `covered=${d.covered}`,
    `resolved=${d.resolved}`, `held=${d.held}`, `reverted=${d.reverted}`,
    `merge_rate=${text(d.merge_rate)}`,
    `ci_first_pass=${d.ci_first_pass_rate === null ? 'unknown' : `${d.ci_first_pass_rate} (${d.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(d.cost_usd_mean)}`,
    `wall_s_mean=${text(d.wall_s_mean)}`,
    `empty=${d.empty_rate === null ? 'unknown' : `${d.empty_rate} (${d.empty_known} known)`}`,
  ].join(' ');
}

function skipDeclineLine(d: SkipDeclineOutcomeTally): string {
  return [
    `skip_reason=${text(d.reason)}`,
    `jobs=${d.jobs}`, `resolved=${d.resolved}`, `held=${d.held}`, `reverted=${d.reverted}`,
    `merge_rate=${text(d.merge_rate)}`,
    `ci_first_pass=${d.ci_first_pass_rate === null ? 'unknown' : `${d.ci_first_pass_rate} (${d.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(d.cost_usd_mean)}`,
    `wall_s_mean=${text(d.wall_s_mean)}`,
    `empty=${d.empty_rate === null ? 'unknown' : `${d.empty_rate} (${d.empty_known} known)`}`,
  ].join(' ');
}

function noopLine(n: NoopOutcomeTally): string {
  return [
    `noop_reason=${text(n.reason)}`,
    `jobs=${n.jobs}`, `covered=${n.covered}`,
    `resolved=${n.resolved}`, `held=${n.held}`, `reverted=${n.reverted}`,
    `merge_rate=${text(n.merge_rate)}`,
    `ci_first_pass=${n.ci_first_pass_rate === null ? 'unknown' : `${n.ci_first_pass_rate} (${n.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(n.cost_usd_mean)}`,
    `wall_s_mean=${text(n.wall_s_mean)}`,
    `empty=${n.empty_rate === null ? 'unknown' : `${n.empty_rate} (${n.empty_known} known)`}`,
  ].join(' ');
}

function taskOutcomeLine(t: TaskOutcomeTally): string {
  return [
    `task_outcome=${text(t.task_outcome)}`,
    `jobs=${t.jobs}`,
    `resolved=${t.resolved}`, `held=${t.held}`, `reverted=${t.reverted}`,
    `merge_rate=${text(t.merge_rate)}`,
    `ci_first_pass=${t.ci_first_pass_rate === null ? 'unknown' : `${t.ci_first_pass_rate} (${t.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(t.cost_usd_mean)}`,
    `wall_s_mean=${text(t.wall_s_mean)}`,
    `empty=${t.empty_rate === null ? 'unknown' : `${t.empty_rate} (${t.empty_known} known)`}`,
  ].join(' ');
}

function hintBlockLine(b: HintBlockOutcomeTally): string {
  return [
    `blocked_by=${b.code}`,
    `jobs=${b.jobs}`, `hinted=${b.hinted}`,
    `resolved=${b.resolved}`, `held=${b.held}`, `reverted=${b.reverted}`,
    `merge_rate=${text(b.merge_rate)}`,
    `ci_first_pass=${b.ci_first_pass_rate === null ? 'unknown' : `${b.ci_first_pass_rate} (${b.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(b.cost_usd_mean)}`,
    `wall_s_mean=${text(b.wall_s_mean)}`,
    `empty=${b.empty_rate === null ? 'unknown' : `${b.empty_rate} (${b.empty_known} known)`}`,
  ].join(' ');
}

function recoveryLine(r: RecoveryOutcomeTally): string {
  return [
    `recovery_reason=${text(r.reason)}`,
    `jobs=${r.jobs}`,
    `resolved=${r.resolved}`, `held=${r.held}`, `reverted=${r.reverted}`,
    `merge_rate=${text(r.merge_rate)}`,
    `ci_first_pass=${r.ci_first_pass_rate === null ? 'unknown' : `${r.ci_first_pass_rate} (${r.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(r.cost_usd_mean)}`,
    `wall_s_mean=${text(r.wall_s_mean)}`,
    `empty=${r.empty_rate === null ? 'unknown' : `${r.empty_rate} (${r.empty_known} known)`}`,
    `parents_known=${r.parents_known}`,
    `parent_resolved=${r.parent_resolved}`, `parent_held=${r.parent_held}`, `parent_reverted=${r.parent_reverted}`,
    `parent_merge_rate=${text(r.parent_merge_rate)}`,
  ].join(' ');
}

function nodeLine(n: NodeOutcomeTally): string {
  return [
    `node_id=${text(n.node_id)}`,
    `jobs=${n.jobs}`, `succeeded=${n.succeeded}`, `fenced=${n.fenced}`, `failed=${n.failed}`,
    `resolved=${n.resolved}`, `held=${n.held}`, `reverted=${n.reverted}`,
    `merge_rate=${text(n.merge_rate)}`,
    `ci_first_pass=${n.ci_first_pass_rate === null ? 'unknown' : `${n.ci_first_pass_rate} (${n.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(n.cost_usd_mean)}`,
    `wall_s_mean=${text(n.wall_s_mean)}`,
    `empty=${n.empty_rate === null ? 'unknown' : `${n.empty_rate} (${n.empty_known} known)`}`,
    `pack_known=${n.pack_known}`,
  ].join(' ');
}

function sessionPoolLine(s: SessionPoolOutcomeTally): string {
  return [
    `session_pool_outcome=${text(s.session_pool_outcome)}`,
    `jobs=${s.jobs}`, `resolved=${s.resolved}`, `held=${s.held}`, `reverted=${s.reverted}`,
    `merge_rate=${text(s.merge_rate)}`,
    `ci_first_pass=${s.ci_first_pass_rate === null ? 'unknown' : `${s.ci_first_pass_rate} (${s.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(s.cost_usd_mean)}`,
    `wall_s_mean=${text(s.wall_s_mean)}`,
    `empty=${s.empty_rate === null ? 'unknown' : `${s.empty_rate} (${s.empty_known} known)`}`,
    `session_known=${s.session_known}`,
  ].join(' ');
}

function diffSizeLine(d: DiffSizeOutcomeTally): string {
  return [
    `diff_band=${d.band}`,
    `jobs=${d.jobs}`, `resolved=${d.resolved}`, `held=${d.held}`, `reverted=${d.reverted}`,
    `merge_rate=${text(d.merge_rate)}`,
    `ci_first_pass=${d.ci_first_pass_rate === null ? 'unknown' : `${d.ci_first_pass_rate} (${d.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(d.cost_usd_mean)}`,
    `wall_s_mean=${text(d.wall_s_mean)}`,
    `empty=${d.empty_rate === null ? 'unknown' : `${d.empty_rate} (${d.empty_known} known)`}`,
    `diff_files_mean=${d.diff_files_mean === null ? 'unknown' : `${d.diff_files_mean} (${d.files_known} known)`}`,
  ].join(' ');
}

function crossReviewLine(c: CrossReviewOutcomeTally): string {
  return [
    `cross_review=${text(c.verdict)}`,
    `jobs=${c.jobs}`,
    `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
    `at_known=${c.at_known}`,
  ].join(' ');
}

function crossReviewReasonLine(c: CrossReviewReasonOutcomeTally): string {
  return [
    `cross_review=${text(c.verdict)}`,
    `cross_review_reason=${c.code}`,
    `jobs=${c.jobs}`,
    `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
    `at_known=${c.at_known}`,
  ].join(' ');
}

function marketReasonLine(m: MarketReasonOutcomeTally): string {
  return [
    `market_reason=${m.code}`,
    `jobs=${m.jobs}`, `chosen=${m.chosen}`,
    `resolved=${m.resolved}`, `held=${m.held}`, `reverted=${m.reverted}`,
    `merge_rate=${text(m.merge_rate)}`,
    `ci_first_pass=${m.ci_first_pass_rate === null ? 'unknown' : `${m.ci_first_pass_rate} (${m.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(m.cost_usd_mean)}`,
    `wall_s_mean=${text(m.wall_s_mean)}`,
    `empty=${m.empty_rate === null ? 'unknown' : `${m.empty_rate} (${m.empty_known} known)`}`,
  ].join(' ');
}

function marketMoveLine(m: MarketMoveOutcomeTally): string {
  return [
    `market_preferred=${text(m.market_preferred)}`, `market_lane=${text(m.market_lane)}`,
    `jobs=${m.jobs}`,
    `resolved=${m.resolved}`, `held=${m.held}`, `reverted=${m.reverted}`,
    `merge_rate=${text(m.merge_rate)}`,
    `ci_first_pass=${m.ci_first_pass_rate === null ? 'unknown' : `${m.ci_first_pass_rate} (${m.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(m.cost_usd_mean)}`,
    `wall_s_mean=${text(m.wall_s_mean)}`,
    `empty=${m.empty_rate === null ? 'unknown' : `${m.empty_rate} (${m.empty_known} known)`}`,
    `overridden=${m.overridden}`, `landed=${m.landed}`, `diverged=${m.diverged}`, `ran_anyway=${m.ran_anyway}`,
  ].join(' ');
}

function marketRejectedLine(m: MarketRejectedOutcomeTally): string {
  return [
    `rejected_lane=${text(m.lane)}`, `rejected_reason=${m.code}`,
    `jobs=${m.jobs}`, `chosen=${m.chosen}`,
    `resolved=${m.resolved}`, `held=${m.held}`, `reverted=${m.reverted}`,
    `merge_rate=${text(m.merge_rate)}`,
    `ci_first_pass=${m.ci_first_pass_rate === null ? 'unknown' : `${m.ci_first_pass_rate} (${m.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(m.cost_usd_mean)}`,
    `wall_s_mean=${text(m.wall_s_mean)}`,
    `empty=${m.empty_rate === null ? 'unknown' : `${m.empty_rate} (${m.empty_known} known)`}`,
  ].join(' ');
}

function marketViewLine(v: MarketViewOutcomeTally): string {
  return [
    `market_view_signal=${v.signal}`, `market_view_band=${v.band}`,
    `jobs=${v.jobs}`, `resolved=${v.resolved}`, `held=${v.held}`, `reverted=${v.reverted}`,
    `merge_rate=${text(v.merge_rate)}`,
    `ci_first_pass=${v.ci_first_pass_rate === null ? 'unknown' : `${v.ci_first_pass_rate} (${v.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(v.cost_usd_mean)}`,
    `wall_s_mean=${text(v.wall_s_mean)}`,
    `empty=${v.empty_rate === null ? 'unknown' : `${v.empty_rate} (${v.empty_known} known)`}`,
    `figure=${v.figure_mean === null ? 'unknown' : `${v.figure_mean} (${v.figure_known} known)`}`,
  ].join(' ');
}

function mergeSignalLine(s: MergeSignalOutcomeTally): string {
  return [
    `merge_signal=${s.signal}`,
    `jobs=${s.jobs}`, `observations=${s.observations}`,
    `resolved=${s.resolved}`, `held=${s.held}`, `reverted=${s.reverted}`,
    `merge_rate=${text(s.merge_rate)}`,
    `ci_first_pass=${s.ci_first_pass_rate === null ? 'unknown' : `${s.ci_first_pass_rate} (${s.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(s.cost_usd_mean)}`,
    `wall_s_mean=${text(s.wall_s_mean)}`,
    `empty=${s.empty_rate === null ? 'unknown' : `${s.empty_rate} (${s.empty_known} known)`}`,
  ].join(' ');
}

function wallTimeLine(w: WallTimeOutcomeTally): string {
  return [
    `wall_band=${w.band}`,
    `jobs=${w.jobs}`, `resolved=${w.resolved}`, `held=${w.held}`, `reverted=${w.reverted}`,
    `merge_rate=${text(w.merge_rate)}`,
    `ci_first_pass=${w.ci_first_pass_rate === null ? 'unknown' : `${w.ci_first_pass_rate} (${w.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(w.cost_usd_mean)}`,
    `wall_s_mean=${text(w.wall_s_mean)}`,
    `empty=${w.empty_rate === null ? 'unknown' : `${w.empty_rate} (${w.empty_known} known)`}`,
  ].join(' ');
}

function passkBandLine(p: PasskOutcomeTally): string {
  return [
    `passk_band=${p.band}`,
    `jobs=${p.jobs}`, `pairs=${p.pairs}`,
    `resolved=${p.resolved}`, `held=${p.held}`, `reverted=${p.reverted}`,
    `merge_rate=${text(p.merge_rate)}`,
    `ci_first_pass=${p.ci_first_pass_rate === null ? 'unknown' : `${p.ci_first_pass_rate} (${p.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(p.cost_usd_mean)}`,
    `wall_s_mean=${text(p.wall_s_mean)}`,
    `empty=${p.empty_rate === null ? 'unknown' : `${p.empty_rate} (${p.empty_known} known)`}`,
    `passk_mean=${text(p.passk_mean)}`,
  ].join(' ');
}

function phaseTimeLine(p: PhaseTimeOutcomeTally): string {
  return [
    `phase=${p.phase}`, `phase_band=${p.band}`,
    `jobs=${p.jobs}`, `resolved=${p.resolved}`, `held=${p.held}`, `reverted=${p.reverted}`,
    `merge_rate=${text(p.merge_rate)}`,
    `ci_first_pass=${p.ci_first_pass_rate === null ? 'unknown' : `${p.ci_first_pass_rate} (${p.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(p.cost_usd_mean)}`,
    `wall_s_mean=${text(p.wall_s_mean)}`,
    `wait_s_mean=${text(p.wait_s_mean)}`,
    `empty=${p.empty_rate === null ? 'unknown' : `${p.empty_rate} (${p.empty_known} known)`}`,
  ].join(' ');
}

function launchPostureLine(p: LaunchPostureOutcomeTally): string {
  return [
    `posture=${p.signal}`, `posture_band=${p.band}`,
    `jobs=${p.jobs}`, `resolved=${p.resolved}`, `held=${p.held}`, `reverted=${p.reverted}`,
    `merge_rate=${text(p.merge_rate)}`,
    `ci_first_pass=${p.ci_first_pass_rate === null ? 'unknown' : `${p.ci_first_pass_rate} (${p.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(p.cost_usd_mean)}`,
    `wall_s_mean=${text(p.wall_s_mean)}`,
    `empty=${p.empty_rate === null ? 'unknown' : `${p.empty_rate} (${p.empty_known} known)`}`,
    `posture_mean=${text(p.posture_mean)}`,
  ].join(' ');
}

function poolThrottleLine(t: PoolThrottleOutcomeTally): string {
  return [
    `pool_kind=${t.kind}`,
    `jobs=${t.jobs}`, `resolved=${t.resolved}`, `held=${t.held}`, `reverted=${t.reverted}`,
    `merge_rate=${text(t.merge_rate)}`,
    `ci_first_pass=${t.ci_first_pass_rate === null ? 'unknown' : `${t.ci_first_pass_rate} (${t.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(t.cost_usd_mean)}`,
    `wall_s_mean=${text(t.wall_s_mean)}`,
    `empty=${t.empty_rate === null ? 'unknown' : `${t.empty_rate} (${t.empty_known} known)`}`,
    `mem_free_pct_mean=${text(t.mem_free_pct_mean)}`,
    `swap_gb_mean=${text(t.swap_gb_mean)}`,
  ].join(' ');
}

function launchCostLine(t: LaunchCostOutcomeTally): string {
  return [
    `signal=${t.signal}`, `band=${t.band}`,
    `jobs=${t.jobs}`, `resolved=${t.resolved}`, `held=${t.held}`, `reverted=${t.reverted}`,
    `merge_rate=${text(t.merge_rate)}`,
    `ci_first_pass=${t.ci_first_pass_rate === null ? 'unknown' : `${t.ci_first_pass_rate} (${t.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(t.cost_usd_mean)}`,
    `wall_s_mean=${text(t.wall_s_mean)}`,
    `empty=${t.empty_rate === null ? 'unknown' : `${t.empty_rate} (${t.empty_known} known)`}`,
    `figure_mean=${text(t.figure_mean)}`,
    `measured=${t.measured}`, `partial=${t.partial}`,
  ].join(' ');
}

function reviewLoadLine(t: ReviewLoadOutcomeTally): string {
  return [
    `review_state=${text(t.state)}`, `review_band=${t.band}`,
    `jobs=${t.jobs}`, `resolved=${t.resolved}`, `held=${t.held}`, `reverted=${t.reverted}`,
    `merge_rate=${text(t.merge_rate)}`,
    `ci_first_pass=${t.ci_first_pass_rate === null ? 'unknown' : `${t.ci_first_pass_rate} (${t.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(t.cost_usd_mean)}`,
    `wall_s_mean=${text(t.wall_s_mean)}`,
    `empty=${t.empty_rate === null ? 'unknown' : `${t.empty_rate} (${t.empty_known} known)`}`,
    `findings_mean=${t.findings_mean === null ? 'unknown' : `${t.findings_mean} (${t.findings_known} known)`}`,
  ].join(' ');
}

function costLine(c: CostOutcomeTally): string {
  return [
    `cost_signal=${c.signal}`, `cost_band=${c.band}`,
    `jobs=${c.jobs}`, `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
    `figure_mean=${text(c.figure_mean)}`,
  ].join(' ');
}

function jobCostLine(c: JobCostOutcomeTally): string {
  return [
    `job_cost_lane=${text(c.lane)}`,
    `jobs=${c.jobs}`,
    `modeled_usd_mean=${text(c.modeled_usd_mean)}`,
    `modeled_per_merge=${text(c.modeled_per_merge_usd)}`,
    `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
  ].join(' ');
}

function tokenMixLine(t: TokenMixOutcomeTally): string {
  return [
    `mix_lane=${text(t.lane)}`,
    `jobs=${t.jobs}`, `resolved=${t.resolved}`, `held=${t.held}`, `reverted=${t.reverted}`,
    `merge_rate=${text(t.merge_rate)}`,
    `ci_first_pass=${t.ci_first_pass_rate === null ? 'unknown' : `${t.ci_first_pass_rate} (${t.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(t.cost_usd_mean)}`,
    `wall_s_mean=${text(t.wall_s_mean)}`,
    `empty=${t.empty_rate === null ? 'unknown' : `${t.empty_rate} (${t.empty_known} known)`}`,
    `tokens_total_mean=${t.tokens_total_mean === null ? 'unknown' : `${t.tokens_total_mean} (${t.tokens_total_known} known)`}`,
    `mix_known=${t.mix_known}`,
    `fresh_input_share=${text(t.fresh_input_share_mean)}`, `cache_read_share=${text(t.cache_read_share_mean)}`,
    `cache_write_share=${text(t.cache_write_share_mean)}`, `output_share=${text(t.output_share_mean)}`,
  ].join(' ');
}

function coverLine(c: CoverOutcomeTally): string {
  return [
    `cover_kind=${text(c.kind)}`, `cover_reason=${text(c.reason)}`,
    `links=${c.links}`, `self_links=${c.self_links}`,
    `covers=${c.covers}`, `cover_known=${c.cover_known}`, `cover_absent=${c.cover_absent}`,
    `cover_open=${c.cover_open}`, `cover_closed=${c.cover_closed}`,
    `cover_held=${c.cover_held}`, `cover_reverted=${c.cover_reverted}`,
    `cover_resolved=${c.cover_resolved}`,
    `cover_merge_rate=${text(c.cover_merge_rate)}`,
  ].join(' ');
}

/**
 * The per-job `market_view` label — the market's recorded view of
 * the lane that ran the job: `<lane>@field=value,…` listing only
 * the recorded signals (unrecorded fields stay off the label,
 * never zero-filled); `unknown` when no resolved decision carried
 * a ranking_inputs entry for the outcome's standing lane.
 */
function marketViewText(v: MarketViewEvidence | null): string {
  // `== null` covers the absent key too: hand-built outcome records
  // in older suites predate the field and leave it undefined.
  if (v == null) return 'unknown';
  const parts: string[] = [];
  if (v.yield_rate !== null) parts.push(`yield_rate=${v.yield_rate}`);
  if (v.empty_rate !== null) parts.push(`empty_rate=${v.empty_rate}`);
  if (v.latency_s !== null) parts.push(`latency_s=${v.latency_s}`);
  if (v.utilization !== null) parts.push(`utilization=${v.utilization}`);
  if (v.advisory_utilization !== null) parts.push(`advisory_utilization=${v.advisory_utilization}`);
  if (v.deadline_lead_s !== null) parts.push(`deadline_lead_s=${v.deadline_lead_s}`);
  if (v.spend_down_projected_unused_pct !== null) parts.push(`spend_down_projected_unused_pct=${v.spend_down_projected_unused_pct}`);
  if (v.cost_class !== null) parts.push(`cost_class=${v.cost_class}`);
  if (v.posture !== null) parts.push(`posture=${v.posture}`);
  return `${v.lane}@${parts.length === 0 ? 'unmeasured' : parts.join(',')}`;
}

function attemptIdentityLine(t: AttemptIdentityOutcomeTally): string {
  return [
    `identity_kind=${text(t.kind)}`, `identity=${t.identity}`,
    `members=${t.members}`, `lanes=[${t.lanes.join(',')}]`, `bases=${t.bases}`,
    `resolved=${t.resolved}`, `held=${t.held}`, `reverted=${t.reverted}`,
    `verdicts=${t.verdicts}`, `merge_rate=${text(t.merge_rate)}`,
    `ci_first_pass_known=${t.ci_first_pass_known}`, `ci_first_pass_rate=${text(t.ci_first_pass_rate)}`,
    `cost_known=${t.cost_known}`, `cost_usd_mean=${text(t.cost_usd_mean)}`,
    `wall_known=${t.wall_known}`, `wall_s_mean=${text(t.wall_s_mean)}`,
    `empty_known=${t.empty_known}`, `empty=${t.empty}`, `empty_rate=${text(t.empty_rate)}`,
    `deferred=${t.deferred}`, `noop=${t.noop}`, `skipped=${t.skipped}`,
  ].join(' ');
}

function handoffLine(h: HandoffOutcomeTally): string {
  return [
    `handoff_trigger=${h.trigger}`, `handoff_lane=${text(h.lane)}`, `handoff_target=${text(h.target)}`,
    `jobs=${h.jobs}`, `resolved=${h.resolved}`, `held=${h.held}`, `reverted=${h.reverted}`,
    `merge_rate=${text(h.merge_rate)}`,
    `ci_first_pass=${h.ci_first_pass_rate === null ? 'unknown' : `${h.ci_first_pass_rate} (${h.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(h.cost_usd_mean)}`,
    `wall_s_mean=${text(h.wall_s_mean)}`,
    `empty=${h.empty_rate === null ? 'unknown' : `${h.empty_rate} (${h.empty_known} known)`}`,
    `landed=${h.landed}`, `diverged=${h.diverged}`,
  ].join(' ');
}

function failureClassLine(c: FailureClassOutcomeTally): string {
  return [
    `failure_class=${c.failure_class}`,
    `jobs=${c.jobs}`, `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
  ].join(' ');
}

function emptyClassLine(c: EmptyClassOutcomeTally): string {
  return [
    `empty_class=${text(c.empty_class)}`,
    `jobs=${c.jobs}`, `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
  ].join(' ');
}

function sublaneLine(c: SublaneOutcomeTally): string {
  return [
    `sublane=${text(c.sublane)}`,
    `jobs=${c.jobs}`, `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
  ].join(' ');
}

function laneOverrideLine(c: LaneOverrideOutcomeTally): string {
  return [
    `lane_override=${c.reason}`,
    `jobs=${c.jobs}`, `hinted=${c.hinted}`,
    `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
  ].join(' ');
}

function claimMoveLine(c: ClaimMoveOutcomeTally): string {
  return [
    `lane_hint=${text(c.lane_hint)}`, `lane=${text(c.lane)}`,
    `jobs=${c.jobs}`,
    `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
    `reasons=${c.reasons.map((r) => `${r.reason}:${r.jobs}`).join('+') || 'unknown'}`,
    `market_matched=${c.market_matched}`, `market_diverged=${c.market_diverged}`,
  ].join(' ');
}

function queueRerouteLine(c: QueueRerouteOutcomeTally): string {
  return [
    `queue_reroute_from=${text(c.queue_reroute_from)}`, `queue_reroute_to=${text(c.queue_reroute_to)}`,
    `jobs=${c.jobs}`,
    `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
    `reasons=${c.reasons.map((r) => `${r.reason}:${r.jobs}`).join('+') || 'unknown'}`,
    `landed=${c.landed}`, `diverged=${c.diverged}`, `ran_from=${c.ran_from}`,
  ].join(' ');
}

function exitCodeLine(c: ExitCodeOutcomeTally): string {
  return [
    `exit_class=${c.exit_class}`,
    `jobs=${c.jobs}`, `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
  ].join(' ');
}

function mergeQueueReasonLine(m: MergeQueueReasonOutcomeTally): string {
  return [
    `merge_queue_reason=${text(m.reason)}`,
    `jobs=${m.jobs}`,
    `resolved=${m.resolved}`, `held=${m.held}`, `reverted=${m.reverted}`,
    `merge_rate=${text(m.merge_rate)}`,
    `ci_first_pass=${m.ci_first_pass_rate === null ? 'unknown' : `${m.ci_first_pass_rate} (${m.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(m.cost_usd_mean)}`,
    `wall_s_mean=${text(m.wall_s_mean)}`,
    `empty=${m.empty_rate === null ? 'unknown' : `${m.empty_rate} (${m.empty_known} known)`}`,
    `conflicts=${m.conflicts}`, `check_failures=${m.check_failures}`, `retries=${m.retries}`, `recuts=${m.recuts}`,
  ].join(' ');
}

function usageGapLine(g: UsageGapOutcomeTally): string {
  return [
    `usage_gap=${text(g.reason)}`,
    `jobs=${g.jobs}`, `usage_known=${g.usage_known}`,
    `resolved=${g.resolved}`, `held=${g.held}`, `reverted=${g.reverted}`,
    `merge_rate=${text(g.merge_rate)}`,
    `ci_first_pass=${g.ci_first_pass_rate === null ? 'unknown' : `${g.ci_first_pass_rate} (${g.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(g.cost_usd_mean)}`,
    `wall_s_mean=${text(g.wall_s_mean)}`,
    `empty=${g.empty_rate === null ? 'unknown' : `${g.empty_rate} (${g.empty_known} known)`}`,
  ].join(' ');
}

function usageProvenanceLine(c: UsageProvenanceOutcomeTally): string {
  return [
    `kind=${c.kind}`, `label=${c.label}`,
    `jobs=${c.jobs}`, `tokens_known=${c.tokens_known}`,
    `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
  ].join(' ');
}

function emptyVerdictLine(c: EmptyVerdictTally): string {
  return [
    `empty_verdict=${c.verdict}`,
    `jobs=${c.jobs}`,
    `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `diff_files_mean=${text(c.diff_files_mean)}`,
    `diff_lines_mean=${text(c.diff_lines_mean)}`,
  ].join(' ');
}

function redMasterLine(c: RedMasterOutcomeTally): string {
  return [
    `red_master_state=${c.state}`,
    `jobs=${c.jobs}`,
    `resolved=${c.resolved}`, `held=${c.held}`, `reverted=${c.reverted}`,
    `merge_rate=${text(c.merge_rate)}`,
    `ci_first_pass=${c.ci_first_pass_rate === null ? 'unknown' : `${c.ci_first_pass_rate} (${c.ci_first_pass_known} known)`}`,
    `cost_usd_mean=${text(c.cost_usd_mean)}`,
    `wall_s_mean=${text(c.wall_s_mean)}`,
    `empty=${c.empty_rate === null ? 'unknown' : `${c.empty_rate} (${c.empty_known} known)`}`,
    `minutes_to_fix=${c.minutes_to_fix_mean === null ? 'unknown' : `${c.minutes_to_fix_mean} (${c.minutes_to_fix_known} known)`}`,
  ].join(' ');
}

function outcomeLine(o: RouterOutcome): string {
  const mq = o.merge_queue;
  const mergeQueue = mq === null ? 'unknown'
    : `events:${mq.events},blocked:[${mq.blocked_reasons.join(',')}],conflicts:${mq.conflicts},` +
      `check_failures:${mq.check_failures},required_check_failures:${mq.required_check_failures},` +
      `checks_passed:${mq.checks_passed},check_observations:${mq.check_observations},` +
      `retries:${mq.retries},retry_failures:${mq.retry_failures},recuts:${mq.recuts},` +
      `auto_merge:${mq.auto_merge ?? 'unknown'}`;
  const cr = o.cross_review;
  const crossReview = cr === null ? 'unknown'
    : `${cr.outcome}@${cr.at ?? 'unknown'}${cr.reasons === null ? '' : `[${cr.reasons.join(',')}]`}`;
  const rl = o.review_load;
  const reviewLoad = rl === null ? 'unknown'
    : `${rl.state},findings:${rl.findings === null ? 'unknown' : rl.findings},sampled:${rl.sampled}@${rl.at}`;
  const rm = o.red_master;
  const redMaster = rm == null ? 'unknown'
    : `detected@${rm.detected_at},sha:${rm.culprit_sha ?? 'unknown'},` +
      `fix:${rm.fix_pr === null ? 'unresolved' : `#${rm.fix_pr}`},` +
      `fixed@${rm.fixed_at ?? 'unresolved'},minutes:${rm.minutes_to_fix ?? 'unknown'}`;
  return [
    o.job_id,
    `lane=${text(o.lane)}`, `model=${text(o.model)}`, `tier=${text(o.tier)}`, `work_class=${text(o.work_class)}`, `repo=${text(o.repo)}`,
    `lane_hint=${text(o.lane_hint)}`, `lane_override=${text(o.lane_override)}`, `claimed=${o.claimed === true}`,
    `sublane=${text(o.sublane)}`, `ab=${text(o.ab)}`, `arm=${text(o.arm)}`,
    `merged=${text(o.merged)}`, `reverted=${text(o.reverted)}`, `ci_first_pass=${text(o.ci_first_pass)}`,
    `cost_usd=${text(o.cost_usd)}`, `pool_pct_used=${text(o.pool_pct_used)}`, `acus=${text(o.acus)}`, `modeled_cost_usd=${text(o.modeled_cost_usd)}`, `wall_s=${text(o.wall_s)}`, `ttm_s=${text(o.ttm_s)}`, `queue_wait_s=${text(o.queue_wait_s)}`, `ci_wall_s=${text(o.ci_wall_s)}`, `publish_wait_s=${text(o.publish_wait_s)}`, `publish_class=${text(o.publish_class)}`, `publish_inferred=${text(o.publish_inferred)}`, `batch_size=${text(o.batch_size)}`, `tokens_total=${text(o.tokens_total)}`, `passk=${text(o.passk)}`,
    `empty=${text(o.empty)}`, `exit_code=${text(o.exit_code)}`, `failure_class=${text(o.failure_class)}`,
    `launch_fail_reason=${text(o.launch_fail_reason)}`, `launch_fail_class=${text(o.launch_fail_class)}`,
    `launch_fail_action=${text(o.launch_fail_action)}`, `launch_fail_attempt=${text(o.launch_fail_attempt)}`,
    `empty_class=${text(o.empty_class)}`, `empty_tag=${text(o.empty_tag)}`, `task_outcome=${text(o.task_outcome)}`,
    `skipped=${text(o.skipped)}`, `skip_reason=${text(o.skip_reason)}`, `skip_code=${text(o.skip_code)}`,
    `deferred=${text(o.deferred)}`, `defer_reason=${text(o.defer_reason)}`, `defer_repeat_of=${text(o.defer_repeat_of)}`,
    `noop=${text(o.noop)}`, `noop_reason=${text(o.noop_reason)}`, `noop_repeat_of=${text(o.noop_repeat_of)}`,
    `lane_hint_blocked_by=${o.lane_hint_blocked_by === null ? 'unknown' : `[${o.lane_hint_blocked_by.join(',')}]`}`,
    `market_lane=${text(o.market_lane)}`, `market_preferred=${text(o.market_preferred)}`, `market_override=${text(o.market_override)}`,
    `market_reasons=${o.market_reasons === null ? 'unknown' : `[${o.market_reasons.join(',')}]`}`,
    `market_rejected=${o.market_rejected === null ? 'unknown' : `[${o.market_rejected.map(e => e.reasons === null ? e.lane : `${e.lane}:${e.reasons.join('+')}`).join(';')}]`}`,
    `market_view=${marketViewText(o.market_view)}`,
    // `?? null`/`== null` cover the absent key too: hand-built outcome
    // records in older suites predate the queue_reroute fields and
    // leave them undefined.
    `queue_reroute_from=${text(o.queue_reroute_from ?? null)}`, `queue_reroute_to=${text(o.queue_reroute_to ?? null)}`,
    `queue_reroute_reasons=${o.queue_reroute_reasons == null ? 'unknown' : `[${o.queue_reroute_reasons.join(',')}]`}`,
    `queue_reroute_deadline_at=${text(o.queue_reroute_deadline_at ?? null)}`,
    `handoff_trigger=${text(o.handoff_trigger)}`, `handoff_lane=${text(o.handoff_lane)}`, `handoff_target=${text(o.handoff_target)}`,
    `provider_wall_trigger=${text(o.provider_wall_trigger)}`, `provider_wall_pattern=${text(o.provider_wall_pattern)}`, `provider_wall_lane=${text(o.provider_wall_lane)}`,
    `pool_kind=${text(o.pool_kind)}`, `pool_mem_free_pct=${text(o.pool_mem_free_pct)}`, `pool_swap_gb=${text(o.pool_swap_gb)}`,
    `node_outcome=${text(o.node_outcome)}`, `node_id=${text(o.node_id)}`, `node_pack=${text(o.node_pack)}`,
    `session_pool_outcome=${text(o.session_pool_outcome)}`, `session_pool_id=${text(o.session_pool_id)}`,
    `recovery_parent=${text(o.recovery_parent)}`, `recovery_reason=${text(o.recovery_reason)}`,
    `spawned_recovery=${text(o.spawned_recovery)}`, `spawned_recovery_child=${text(o.spawned_recovery_child)}`,
    `launch_cost_status=${text(o.launch_cost_status)}`, `launch_peak_processes=${text(o.launch_peak_processes)}`,
    `launch_mean_cpu_pct=${text(o.launch_mean_cpu_pct)}`, `launch_peak_cpu_pct=${text(o.launch_peak_cpu_pct)}`,
    `dupcheck_action=${text(o.dupcheck_action)}`, `dupcheck_confidence=${text(o.dupcheck_confidence)}`, `dupcheck_tag=${text(o.dupcheck_tag)}`,
    `merge_queue=${mergeQueue}`, `cross_review=${crossReview}`, `review_load=${reviewLoad}`,
    `red_master=${redMaster}`,
  ].join(' ');
}

export function routerOutcomeLines(report: RouterOutcomesReport): string[] {
  return [
    `router outcomes state=${report.state} eval=${report.eval_state} spend=${report.spend_state} market=${report.market_state} empty_tags=${report.empty_tag_state} dupcheck=${report.dupcheck_state} merge_events=${report.merge_events_state} red_master=${report.red_master_state} revert_ledger=${report.revert_ledger_state} authority=${report.authority_state} reward=${report.reward_state} launch_cost=${report.launch_cost_state} cross_review=${report.cross_review_state} review_signal=${report.review_signal_state} job_cost=${report.job_cost_state} jobs=${report.total} shown=${report.returned} truncated=${report.truncated} malformed=${report.malformed_rows} unattached=${report.unattached_rows} ambiguous_urls=${report.ambiguous_urls} session_rows=${report.session_rows}`,
    `ledger ${report.path}`,
    ...(report.truncated ? ['coverage: retained tail only; older ledger rows were not read'] : []),
    ...(report.spend_truncated ? ['spend coverage: truncated ledger, spend-derived job costs withheld'] : []),
    ...(report.market_truncated ? ['market coverage: retained tail only; work_class joins cover the newest bytes'] : []),
    ...(report.empty_tag_truncated ? ['empty-tag coverage: retained tail only; empty_tag joins cover the newest bytes'] : []),
    ...(report.dupcheck_truncated ? ['dupcheck coverage: retained tail only; dupcheck_* joins cover the newest bytes'] : []),
    ...(report.merge_events_truncated ? ['merge-event coverage: retained tail only; merge_queue joins cover the newest bytes'] : []),
    ...(report.red_master_truncated ? ['red-master coverage: retained tail only; red_master joins cover the newest bytes'] : []),
    ...(report.authority_state === 'broken'
      ? ['authority coverage: ledger chain broken; authority-recorded revert joins cover only the verified prefix']
      : report.authority_state === 'unreadable'
        ? ['authority coverage: authority ledger unreadable; no authority-recorded reverts joined']
        : []),
    ...(report.reward_truncated ? ['reward coverage: retained tail only; reward-signal joins cover the newest bytes'] : []),
    ...(report.launch_cost_truncated ? ['launch-cost coverage: retained tail only; launch_cost joins cover the newest bytes'] : []),
    ...(report.cross_review_truncated ? ['cross-review coverage: retained tail only; cross_review joins cover the newest bytes'] : []),
    ...(report.review_signal_truncated ? ['review-signal coverage: retained tail only; review_load joins cover the newest bytes'] : []),
    ...(report.job_cost_truncated ? ['job-cost coverage: retained tail only; modeled_cost_usd joins cover the newest bytes'] : []),
    ...report.arms.map(armLine),
    ...report.models.map(modelLine),
    ...report.lanes.map(laneLine),
    ...report.tiers.map(tierLine),
    ...report.repos.map(repoLine),
    ...report.classes.map(classLine),
    ...report.publishes.map(publishLine),
    ...report.batch_sizes.map(batchSizeLine),
    ...report.launch_failures.map(launchFailureLine),
    ...report.areas.map(areaLine),
    ...report.empty_tags.map(emptyTagLine),
    ...report.provider_walls.map(providerWallLine),
    ...report.defers.map(deferLine),
    ...report.skip_declines.map(skipDeclineLine),
    ...report.noops.map(noopLine),
    ...report.task_outcomes.map(taskOutcomeLine),
    ...report.hint_blocks.map(hintBlockLine),
    ...report.recoveries.map(recoveryLine),
    ...report.nodes.map(nodeLine),
    ...report.session_pools.map(sessionPoolLine),
    ...report.diff_sizes.map(diffSizeLine),
    ...report.cross_reviews.map(crossReviewLine),
    ...report.cross_review_reasons.map(crossReviewReasonLine),
    ...report.market_reasons.map(marketReasonLine),
    ...report.market_moves.map(marketMoveLine),
    ...report.market_rejected.map(marketRejectedLine),
    ...report.market_views.map(marketViewLine),
    ...report.merge_signals.map(mergeSignalLine),
    ...report.wall_times.map(wallTimeLine),
    ...report.passk_bands.map(passkBandLine),
    ...report.phase_times.map(phaseTimeLine),
    ...report.launch_postures.map(launchPostureLine),
    ...report.pool_throttles.map(poolThrottleLine),
    ...report.launch_costs.map(launchCostLine),
    ...report.review_loads.map(reviewLoadLine),
    ...report.costs.map(costLine),
    ...report.job_costs.map(jobCostLine),
    ...report.token_mix.map(tokenMixLine),
    ...report.covers.map(coverLine),
    ...report.attempt_identities.map(attemptIdentityLine),
    ...report.handoffs.map(handoffLine),
    ...report.failure_classes.map(failureClassLine),
    ...report.empty_classes.map(emptyClassLine),
    ...report.sublanes.map(sublaneLine),
    ...report.lane_overrides.map(laneOverrideLine),
    ...report.claim_moves.map(claimMoveLine),
    ...report.queue_reroutes.map(queueRerouteLine),
    ...report.exit_codes.map(exitCodeLine),
    ...report.merge_queue_reasons.map(mergeQueueReasonLine),
    ...report.usage_gaps.map(usageGapLine),
    ...report.usage_provenance.map(usageProvenanceLine),
    ...report.empty_verdicts.map(emptyVerdictLine),
    ...report.red_masters.map(redMasterLine),
    ...report.outcomes.map(outcomeLine),
  ];
}

export async function cmdRouterOutcomes(
  args: string[],
  read: typeof readRouterOutcomes = readRouterOutcomes,
): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(ROUTER_OUTCOMES_USAGE); return 0; }
  const parsed = parseArgs(args);
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the fleet read-report family follows. The
  // report envelope is the one the sibling read reports emit.
  if (!parsed) {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'router.outcomes.v1', readOnly: true, error: ROUTER_OUTCOMES_USAGE.split('\n')[0] }));
    console.error(ROUTER_OUTCOMES_USAGE); return 2;
  }
  let result: RouterOutcomeRead;
  try {
    const opts: { runsDir?: string; lane?: string } = {};
    if (parsed.runsDir !== undefined) opts.runsDir = parsed.runsDir;
    if (parsed.lane !== undefined) opts.lane = parsed.lane;
    result = await read(opts);
  } catch { console.error('Router outcomes unavailable.'); return 1; }
  const report = buildRouterOutcomesReport(result, parsed.limit);
  console.log(parsed.json ? JSON.stringify(report) : routerOutcomeLines(report).join('\n'));
  return result.state === 'read' || result.state === 'missing' ? 0 : 1;
}
