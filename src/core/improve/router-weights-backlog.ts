/**
 * Outcome-driven router-weight proposals → self-improvement backlog items.
 *
 * `phm fleet router-weights` (src/cli/fleet-router-weights.ts over
 * src/core/router/weight-proposals.ts) folds the same bounded
 * metrics/jobs.jsonl outcome read every sibling feed shares — held-merge
 * verdicts joined to work-market route_decision classes, api-spend costs,
 * merge-events queue history, cross-review verdicts, launch-cost and
 * reward-signal evidence — into router.weight-proposals.v1: per
 * (work_class, lane) group the observed held-merge rate is compared
 * against an assumed 0.5 baseline and a bounded shift proposed (at least
 * ROUTER_WEIGHT_DEFAULT_MIN_SAMPLES=20 known outcomes per group, shifts
 * capped at 0.1 and clamped to [0, 1]; merges recorded as reverted count
 * as known but never as held). The math is pure and already recovered;
 * the report is advisory-only by design — it writes nothing, never
 * touches weights.json and changes no live routing.
 *
 * Until now the proposal set's only reader was that CLI report — a
 * human had to run it and read it, so statistically-evidenced weight
 * proposals never became work. And the dead end is deeper than
 * discoverability: no caller passes `baselines`, so every group assumes
 * 0.5, and no weights.json or weight consumer exists anywhere in the
 * tree — 'proposed' records that a group's held-merge rate departs from
 * neutral over the retained window, not that a stored weight should
 * move. routerWeightBacklogItems carries each material proposal into
 * discoverBacklog so a session can evaluate the evidence and either
 * wire a bounded weight source into the routing/market decision path or
 * fix the upstream evidence (work-class joins, outcome capture, lane
 * placement) that makes the proposal wrong.
 *
 * Each item's prompt quotes the same recorded evidence the report
 * renders: every per-(work_class, lane) outcome-quality signal the fold
 * tallies (cost units, wall/queue/CI/publish waits, lane overrides,
 * market decisions, rejections and lane views, handoffs, provider walls, pool
 * throttles, merge-queue friction, node and recovery provenance, repo
 * mix) plus the set-level unknown-cohort resolution — how the
 * merged:null remainder splits into the fleet's recorded explanations
 * and the genuinely unresolved share — and the report's fleet-wide
 * usage-capture (`usage_missing`/`usage_source`) and repo tallies over
 * every folded outcome. Side-ledger tallies are quoted only when that
 * ledger read, matching the report's own null-gating; every degraded
 * ledger the report names — eval, api-spend, market, empty-tags,
 * merge-events, revert-outcomes, authority, reward-signals,
 * launch-cost, cross-review and review-signals, degraded state or cut
 * tail alike — is named in the coverage clause so an absent tally
 * reads as "unread", never as "none recorded".
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readRouterOutcomes applies its own bounded no-follow
 *    tails to jobs.jsonl and every joined ledger; nothing is written
 *    and no network is touched. A missing, unreadable or oversized
 *    jobs ledger yields no items; truncated tails are stated as lower
 *    bounds in the prompt.
 *  - Only recorded proposals emit. Groups the fold refuses for
 *    insufficient evidence keep their baseline and never produce an
 *    item; merged:null outcomes count as unknown inside the fold,
 *    never as failures; unclassified outcomes supply no samples.
 *  - Materiality is the feed's own bar: a proposal emits only at
 *    status 'proposed' with |shift| >= ROUTER_WEIGHTS_MIN_SHIFT — a
 *    sub-bar shift is inside the fold's sampling noise at its own
 *    evidence floor and is not worth a session.
 *  - Fleet machinery only: the outcome ledger describes this install's
 *    dispatch machinery and the proposal targets this repository's
 *    routing code, so items emit only when the backlog target's
 *    repository name is 'phantom' — the same last-segment rule the
 *    sibling fleet-evidence sources apply.
 *  - Dedup is downstream: the item id hashes the (work_class, lane)
 *    cell identity — never counts, weights or timestamps — so a
 *    refresh re-derives the same id while the cell stays material,
 *    a recovered or reclassified cell simply stops re-adding, and a
 *    moved proposal refreshes the same item's evidence stamp rather
 *    than spawning a twin.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readRouterOutcomes, type RouterOutcomeEvidenceRow, type RouterOutcomeRead } from '../router/outcomes.js';
import { proposeRouterWeights, type RouterWeightEvidence, type RouterWeightProposal, type RouterWeightProposalSet } from '../router/weight-proposals.js';

/** Items one call may emit; proposal cells are bounded by work_class x lane diversity. */
export const ROUTER_WEIGHTS_MAX_ITEMS = 8;
const ROUTER_WEIGHTS_ITEM_HARD_MAX = 25;
/**
 * Minimum |shift| for an item. The fold proposes any nonzero shift once
 * a group clears its evidence floor, but at the default 20-sample floor
 * a sub-0.05 move is inside sampling noise — the feed's own materiality
 * bar keeps noise-level proposals out of the backlog.
 */
export const ROUTER_WEIGHTS_MIN_SHIFT = 0.05;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: outcome evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface RouterWeightsItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** ASHLR home root override for the ashlarDir-rooted joins (tests). */
  ashlarDir?: string;
  /** Authority-ledger evidence override forwarded to readRouterOutcomes (tests). */
  authorityEvidence?: readonly RouterOutcomeEvidenceRow[] | null;
  /** Proposal evidence floor override forwarded to proposeRouterWeights (default: the fold's own 20). */
  minSamples?: number;
  /** Proposal shift cap override forwarded to proposeRouterWeights (default: the fold's own 0.1). */
  maxShift?: number;
  /** Minimum |shift| for an item (default ROUTER_WEIGHTS_MIN_SHIFT). */
  minShift?: number;
  /** Most items one call emits (default ROUTER_WEIGHTS_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

function round(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
}

/** One `{<field>: string, jobs: number}` tally row the fold caps upstream; the label extractor names its recorded key. */
type TallyRow = { jobs: number };

/** `reason:jobs,…` over a recorded tally; '' when the fold recorded none — never a guessed zero. */
function tallyText<R extends TallyRow>(rows: readonly R[] | null | undefined, label: (row: R) => string): string {
  if (rows === null || rows === undefined || rows.length === 0) return '';
  return rows.map((r) => `${label(r)}:${r.jobs}`).join(',');
}

/**
 * The group's recorded outcome-quality signals in the report's own
 * name=value(known) style and order — every signal `phm fleet
 * router-weights` prints for the same cohort, plus the group's
 * usage_missing coverage count (a jobs-ledger field the report tallies
 * only at set level), so the session weighs the same evidence the
 * report shows. A signal with no recorded coverage is omitted — never
 * rendered as zero; the alternative cost units (acus, pool_pct_used)
 * print beside cost_usd exactly as the report keeps them un-summed.
 */
function evidenceText(e: RouterWeightEvidence): string {
  const parts: string[] = [];
  if (e.ci_first_pass_rate !== null) parts.push(`ci_first_pass=${e.ci_first_pass_rate}(${e.ci_first_pass_known})`);
  if (e.cross_review !== null) {
    const c = e.cross_review;
    parts.push(`cross_review=approve:${c.approve},reject:${c.reject},failed:${c.failed},skipped:${c.skipped}(${e.cross_review_known})`);
  }
  if (e.review_load !== null) {
    const r = e.review_load;
    parts.push(`review_load=${e.review_load_known}` +
      `(triggered:${r.triggered},refused:${r.refused}` +
      (r.findings_mean !== null ? `,findings:${r.findings_mean}` : '') + ')');
  }
  if (e.cost_usd_mean !== null) parts.push(`cost_usd=${round(e.cost_usd_mean)}(${e.cost_known})`);
  if (e.acus_mean !== null) parts.push(`acus=${round(e.acus_mean)}(${e.acus_known})`);
  if (e.pool_pct_used_mean !== null) parts.push(`pool_pct_used=${round(e.pool_pct_used_mean)}(${e.pool_pct_used_known})`);
  if (e.launch_cost_known > 0) {
    parts.push(`launch_cost=${e.launch_cost_known}` +
      `(measured:${e.launch_cost_measured}` +
      (e.launch_peak_processes_mean !== null ? `,peak_processes:${e.launch_peak_processes_mean}` : '') +
      (e.launch_cpu_pct_mean !== null ? `,cpu_pct_mean:${e.launch_cpu_pct_mean}` : '') +
      (e.launch_cpu_pct_peak_mean !== null ? `,cpu_pct_peak:${e.launch_cpu_pct_peak_mean}` : '') +
      ')');
  }
  if (e.launch_mem_free_known > 0 || e.launch_swap_known > 0) {
    const host: string[] = [];
    if (e.launch_mem_free_pct_mean !== null) host.push(`free_pct:${round(e.launch_mem_free_pct_mean)}(${e.launch_mem_free_known})`);
    if (e.launch_swap_gb_mean !== null) host.push(`swap_gb:${round(e.launch_swap_gb_mean)}(${e.launch_swap_known})`);
    host.push(`pressured:${e.launch_pressured}`);
    parts.push(`launch_host=${host.join(',')}`);
  }
  if (e.launch_failures_known > 0) {
    const bits: string[] = [];
    if (e.launch_fail_reasons !== null && e.launch_fail_reasons.length > 0) {
      bits.push(`reasons:${e.launch_fail_reasons.map((r) => `${r.reason}:${r.jobs}`).join(',')}`);
    }
    if (e.launch_fail_classes !== null && e.launch_fail_classes.length > 0) {
      bits.push(`classes:${e.launch_fail_classes.map((r) => `${r.class}:${r.jobs}`).join(',')}`);
    }
    if (e.launch_fail_actions !== null && e.launch_fail_actions.length > 0) {
      bits.push(`actions:${e.launch_fail_actions.map((r) => `${r.action}:${r.jobs}`).join(',')}`);
    }
    if (e.launch_fail_attempt_mean !== null) bits.push(`attempt_mean:${round(e.launch_fail_attempt_mean)}(${e.launch_fail_attempt_known})`);
    parts.push(`launch_fail=${e.launch_failures_known}` + (bits.length > 0 ? `(${bits.join(',')})` : ''));
  }
  if (e.wall_s_mean !== null) parts.push(`wall_s=${round(e.wall_s_mean)}(${e.wall_known})`);
  if (e.ttm_s_mean !== null) parts.push(`ttm_s=${round(e.ttm_s_mean)}(${e.ttm_known})`);
  if (e.queue_wait_s_mean !== null) parts.push(`queue_wait_s=${round(e.queue_wait_s_mean)}(${e.queue_wait_known})`);
  if (e.ci_wall_s_mean !== null) parts.push(`ci_wall_s=${round(e.ci_wall_s_mean)}(${e.ci_wall_known})`);
  if (e.publish_wait_s_mean !== null) parts.push(`publish_wait_s=${round(e.publish_wait_s_mean)}(${e.publish_wait_known})`);
  if (e.lane_blocked_known > 0 && e.lane_blocked_reasons !== null) {
    parts.push(`lane_blocked=${e.lane_blocked_known}(${e.lane_blocked_reasons.map((r) => `${r.reason}:${r.jobs}`).join(',')})`);
  }
  if (e.tokens_total_mean !== null) parts.push(`tokens_total=${round(e.tokens_total_mean)}(${e.tokens_known})`);
  if (e.token_mix_known > 0 && e.token_fresh_input_share_mean !== null && e.token_cache_read_share_mean !== null
      && e.token_cache_write_share_mean !== null && e.token_output_share_mean !== null) {
    parts.push(`token_mix=${e.token_mix_known}` +
      `(fresh:${round(e.token_fresh_input_share_mean)},cache_read:${round(e.token_cache_read_share_mean)},` +
      `cache_write:${round(e.token_cache_write_share_mean)},output:${round(e.token_output_share_mean)})`);
  }
  if (e.diff_files_mean !== null) parts.push(`diff_files=${round(e.diff_files_mean)}(${e.diff_files_known})`);
  if (e.diff_lines_mean !== null) parts.push(`diff_lines=${round(e.diff_lines_mean)}(${e.diff_lines_known})`);
  if (e.passk_mean !== null) parts.push(`passk=${round(e.passk_mean)}(${e.passk_known})`);
  if (e.usage_missing_known > 0) parts.push(`usage_missing=${e.usage_missing_known}`);
  if (e.lane_overrides_known > 0 && e.lane_override_reasons !== null) {
    parts.push(`lane_overrides=${e.lane_overrides_known}(${e.lane_override_reasons.map((r) => `${r.reason}:${r.jobs}`).join(',')})`);
  }
  if (e.market_rejected_known > 0) {
    parts.push(`market_rejected=${e.market_rejected_known}` +
      (e.market_rejected_reasons !== null && e.market_rejected_reasons.length > 0
        ? `(${e.market_rejected_reasons.map((r) => `${r.reason}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.market_decisions_known > 0) {
    parts.push(`market_lane=${e.market_decisions_known}` +
      `(chosen:${e.market_lane_known},agree:${e.market_lane_agree},diverge:${e.market_lane_diverge},none:${e.market_lane_none}` +
      (e.market_lanes !== null && e.market_lanes.length > 0
        ? `,lanes:${e.market_lanes.map((l) => `${l.lane}:${l.jobs}`).join(',')}` : '') + ')');
  }
  if (e.market_preferred_known > 0 && e.market_preferred !== null) {
    parts.push(`market_preferred=${e.market_preferred_known}` +
      `(${e.market_preferred.map((l) => `${l.lane}:${l.jobs}`).join(',')})`);
  }
  if (e.market_overrides_known > 0) {
    parts.push(`market_overrides=${e.market_overrides_known}` +
      (e.market_override_reasons !== null && e.market_override_reasons.length > 0
        ? `(${e.market_override_reasons.map((r) => `${r.reason}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.market_reasons_known > 0 && e.market_reasons !== null) {
    parts.push(`market_reasons=${e.market_reasons_known}` +
      `(${e.market_reasons.map((r) => `${r.reason}:${r.jobs}`).join(',')})`);
  }
  if (e.market_view_known > 0 && e.market_view !== null) {
    const v = e.market_view;
    const figures: string[] = [];
    if (v.utilization_mean !== null) figures.push(`util:${round(v.utilization_mean)}(${v.utilization_known})`);
    if (v.empty_rate_mean !== null) figures.push(`empty_rate:${round(v.empty_rate_mean)}(${v.empty_rate_known})`);
    if (v.yield_rate_mean !== null) figures.push(`yield_rate:${round(v.yield_rate_mean)}(${v.yield_rate_known})`);
    if (v.latency_s_mean !== null) figures.push(`latency_s:${round(v.latency_s_mean)}(${v.latency_known})`);
    if (v.postures.length > 0) figures.push(`postures:${v.postures.map((p) => `${p.posture}:${p.jobs}`).join(',')}`);
    if (v.cost_classes.length > 0) figures.push(`cost_classes:${v.cost_classes.map((c) => `${c.cost_class}:${c.jobs}`).join(',')}`);
    parts.push(`market_view=${e.market_view_known}` + (figures.length > 0 ? `(${figures.join(',')})` : ''));
  }
  if (e.handoff_known > 0) {
    parts.push(`handoff=${e.handoff_known}` +
      (e.handoff_triggers !== null && e.handoff_triggers.length > 0
        ? `(${e.handoff_triggers.map((r) => `${r.trigger}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.provider_wall_known > 0) {
    parts.push(`provider_wall=${e.provider_wall_known}` +
      (e.provider_wall_triggers !== null && e.provider_wall_triggers.length > 0
        ? `(${e.provider_wall_triggers.map((r) => `${r.trigger}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.pool_known > 0) {
    parts.push(`pool=${e.pool_known}` +
      (e.pool_kinds !== null && e.pool_kinds.length > 0
        ? `(${e.pool_kinds.map((r) => `${r.kind}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.pool_mem_free_known > 0 || e.pool_swap_known > 0) {
    const host: string[] = [];
    if (e.pool_mem_free_pct_mean !== null) host.push(`free_pct:${round(e.pool_mem_free_pct_mean)}(${e.pool_mem_free_known})`);
    if (e.pool_swap_gb_mean !== null) host.push(`swap_gb:${round(e.pool_swap_gb_mean)}(${e.pool_swap_known})`);
    host.push(`pressured:${e.pool_pressured}`);
    parts.push(`pool_host=${host.join(',')}`);
  }
  if (e.dupcheck_known > 0) {
    parts.push(`dupcheck=${e.dupcheck_known}` +
      (e.dupcheck_actions !== null && e.dupcheck_actions.length > 0
        ? `(${e.dupcheck_actions.map((r) => `${r.action}:${r.jobs}`).join(',')})` : '') +
      (e.dupcheck_tags !== null && e.dupcheck_tags.length > 0
        ? `[${e.dupcheck_tags.map((r) => `${r.tag}:${r.jobs}`).join(',')}]` : ''));
  }
  if (e.node_outcomes_known > 0) {
    parts.push(`node=${e.node_outcomes_known}` +
      (e.node_verdicts !== null && e.node_verdicts.length > 0
        ? `(${e.node_verdicts.map((r) => `${r.verdict}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.session_pool_outcomes_known > 0) {
    parts.push(`session_pool=${e.session_pool_outcomes_known}` +
      (e.session_pool_verdicts !== null && e.session_pool_verdicts.length > 0
        ? `(${e.session_pool_verdicts.map((r) => `${r.verdict}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.recovery_children_known > 0) {
    parts.push(`recovery_children=${e.recovery_children_known}` +
      (e.recovery_reasons !== null && e.recovery_reasons.length > 0
        ? `(${e.recovery_reasons.map((r) => `${r.reason}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.spawned_recovery_known > 0) parts.push(`spawned_recovery=${e.spawned_recovery_known}`);
  if (e.red_master_known > 0) {
    parts.push(`red_master=${e.red_master_known}` +
      `(unresolved:${e.red_master_unresolved},minutes_to_fix:${e.red_master_minutes_to_fix_mean ?? 'unknown'})`);
  }
  if (e.merge_queue_known > 0) {
    parts.push(`merge_queue=${e.merge_queue_known}` +
      (e.merge_queue_blocked_reasons !== null && e.merge_queue_blocked_reasons.length > 0
        ? `(blocked:${e.merge_queue_blocked_known}[${e.merge_queue_blocked_reasons.map((r) => `${r.reason}:${r.jobs}`).join(',')}],` +
          `check_failures:${e.merge_queue_check_failures_known},required_check_failures:${e.merge_queue_required_check_failures_known},` +
          `checks_passed:${e.merge_queue_checks_passed_known},conflicts:${e.merge_queue_conflicts_known},` +
          `retries:${e.merge_queue_retries_known},recuts:${e.merge_queue_recuts_known})`
        : `(check_failures:${e.merge_queue_check_failures_known},required_check_failures:${e.merge_queue_required_check_failures_known},` +
          `checks_passed:${e.merge_queue_checks_passed_known},conflicts:${e.merge_queue_conflicts_known},` +
          `retries:${e.merge_queue_retries_known},recuts:${e.merge_queue_recuts_known})`));
  }
  if (e.repos_known > 0 && e.repos !== null) {
    parts.push(`repos=${e.repos_known}(${e.repos.map((r) => `${r.repo}:${r.jobs}`).join(',')})`);
  }
  if (e.models_known > 0 && e.models !== null) {
    parts.push(`models=${e.models_known}(${e.models.map((m) => `${m.model}:${m.jobs}`).join(',')})`);
  }
  if (e.tiers_known > 0 && e.tiers !== null) {
    parts.push(`tiers=${e.tiers_known}(${e.tiers.map((t) => `${t.tier}:${t.jobs}`).join(',')})`);
  }
  if (e.sublanes_known > 0 && e.sublanes !== null) {
    parts.push(`sublanes=${e.sublanes_known}(${e.sublanes.map((s) => `${s.sublane}:${s.jobs}`).join(',')})`);
  }
  if (e.batch_members_known > 0) {
    parts.push(`batch=${e.batch_members_known}` +
      `(sized:${e.batch_size_known}` +
      (e.batch_size_mean !== null ? `,size_mean:${round(e.batch_size_mean)}` : '') + ')');
  }
  if (e.areas_known > 0 && e.areas !== null) {
    parts.push(`areas=${e.areas_known}(${e.areas.map((a) => `${a.area}:${a.jobs}`).join(',')})`);
  }
  if (e.experiment_arms_known > 0 && e.experiment_arms !== null) {
    parts.push(`experiment_arms=${e.experiment_arms_known}` +
      `(${e.experiment_arms.map((a) => `${a.ab ?? '-'}/${a.arm ?? '-'}:${a.jobs}`).join(',')})`);
  }
  if (e.claimed_known > 0) parts.push(`claimed=${e.claimed_known}`);
  if (e.task_hash_known > 0) parts.push(`task_hash=${e.task_hash_known}${e.task_hash_repeat_jobs > 0 ? `(repeat:${e.task_hash_repeat_jobs})` : ''}`);
  if (e.prompt_hash_known > 0) parts.push(`prompt_hash=${e.prompt_hash_known}${e.prompt_hash_repeat_jobs > 0 ? `(repeat:${e.prompt_hash_repeat_jobs})` : ''}`);
  if (e.rebase_hash_known > 0) parts.push(`rebase_hash=${e.rebase_hash_known}${e.rebase_hash_repeat_jobs > 0 ? `(repeat:${e.rebase_hash_repeat_jobs})` : ''}`);
  if (e.base_sha_known > 0) parts.push(`base_sha=${e.base_sha_known}`);
  if (e.publish_inferred > 0) parts.push(`publish_inferred=${e.publish_inferred}`);
  return parts.join(', ');
}

/**
 * The fold's unknown-cohort resolution in the report's own
 * `unknown resolution:` shape — the merged:null outcomes the weight
 * math never counts, split into the fleet's recorded explanations
 * (empty finishes, nonzero exits, skip-gate declines, keep-queued
 * deferrals, terminal no-ops, rate-limit handoffs, provider-wall
 * holds, node-runner verdicts) and the genuinely unresolved remainder,
 * with the recorded reason tallies the report prints. Every figure is
 * the fold's own count over the retained window — 0 is a real
 * measurement here, and the tally lists arrive already top-capped
 * upstream, so the line stays bounded. This is the context that says
 * whether a proposal's known_n cohort is the fleet's real merge
 * evidence or a residue of jobs whose verdicts were never recorded.
 */
function resolutionText(set: RouterWeightProposalSet, read: RouterOutcomeRead): string {
  const parts = [
    `empty=${set.unknown_empty}`,
    `diff=${set.unknown_diff}`,
    `nonzero_exit=${set.unknown_nonzero_exit}`,
    `skipped=${set.unknown_skipped}`,
    `deferred=${set.unknown_deferred}`,
    `noop=${set.unknown_noop}`,
    `handoffs=${set.unknown_handoffs}`,
    `provider_walls=${set.unknown_provider_walls}`,
    `node_outcomes=${set.unknown_node_outcomes}`,
    `session_pool_completed=${set.unknown_session_pool_completed}`,
    `publish_verdicts=${set.unknown_publish_verdicts}`,
    `launch_failures=${set.unknown_launch_failures}`,
    `unresolved=${set.unknown_unresolved}`,
  ];
  const add = (name: string, value: string): void => {
    if (value !== '') parts.push(`${name}=${value}`);
  };
  add('failure_classes', tallyText(set.unknown_failure_classes, (r) => r.failure_class));
  add('empty_classes', tallyText(set.unknown_empty_classes, (r) => r.empty_class));
  add('task_outcomes', tallyText(set.unknown_task_outcomes, (r) => r.task_outcome));
  add('skip_reasons', tallyText(set.unknown_skip_reasons, (r) => r.reason));
  add('defer_reasons', tallyText(set.unknown_defer_reasons, (r) => r.reason));
  add('noop_reasons', tallyText(set.unknown_noop_reasons, (r) => r.reason));
  // The remaining tallies join through side ledgers: the report nulls
  // them unless that ledger read, and a 0 here would claim "none
  // recorded" when the fold only knows "unread" — gate the same way.
  if (read.empty_tag_state === 'read') {
    add('empty_tags', tallyText(set.unknown_empty_tags, (r) => r.tag));
  }
  if (read.dupcheck_state === 'read') {
    add('dupcheck', tallyText(set.unknown_dupcheck_actions, (r) => r.action));
    add('dupcheck_tags', tallyText(set.unknown_dupcheck_tags, (r) => r.tag));
  }
  if (read.market_state === 'read') {
    add('market_reasons', tallyText(set.unknown_market_reasons, (r) => r.reason));
    if (set.unknown_market_rejected > 0) {
      const reasons = tallyText(set.unknown_market_rejected_reasons, (r) => r.reason);
      parts.push(`market_rejected=${set.unknown_market_rejected}` + (reasons === '' ? '' : `(${reasons})`));
    }
    // The market's lane-level routing intent for the same cohort —
    // chosen lanes split by whether the job ran where the market
    // picked it, the declared preferred lanes, and the market's own
    // override verdicts: the decision-side sibling of the claim-side
    // lane_overrides segments below. Queue-side diagnostic context,
    // never a reduction of the remainder.
    const laneChosen = set.unknown_market_lane_agree + set.unknown_market_lane_diverge;
    if (laneChosen > 0) {
      const lanes = tallyText(set.unknown_market_lanes, (r) => r.lane);
      parts.push(`market_lane=${laneChosen}(agree:${set.unknown_market_lane_agree},diverge:${set.unknown_market_lane_diverge}` +
        (lanes === '' ? ')' : `,lanes:${lanes})`));
    }
    add('market_preferred', tallyText(set.unknown_market_preferred, (r) => r.lane));
    if (set.unknown_market_overrides > 0) {
      const reasons = tallyText(set.unknown_market_override_reasons, (r) => r.reason);
      parts.push(`market_overrides=${set.unknown_market_overrides}` + (reasons === '' ? '' : `(${reasons})`));
    }
  }
  add('handoff_triggers', tallyText(set.unknown_handoff_triggers, (r) => r.trigger));
  add('handoff_lanes', tallyText(set.unknown_handoff_lanes, (r) => r.lane));
  add('handoff_targets', tallyText(set.unknown_handoff_targets, (r) => r.target));
  add('provider_wall_triggers', tallyText(set.unknown_provider_wall_triggers, (r) => r.trigger));
  add('provider_wall_lanes', tallyText(set.unknown_provider_wall_lanes, (r) => r.lane));
  add('provider_wall_patterns', tallyText(set.unknown_provider_wall_patterns, (r) => r.pattern));
  if (set.unknown_pool_throttles > 0) {
    const kinds = tallyText(set.unknown_pool_kinds, (r) => r.kind);
    parts.push(`pool_throttles=${set.unknown_pool_throttles}` + (kinds === '' ? '' : `(${kinds})`));
  }
  add('node_verdicts', tallyText(set.unknown_node_verdicts, (r) => r.verdict));
  // Session-pool finish rows are jobs-ledger rows like the node
  // verdicts — no side-ledger join — so the verdict tally rides
  // unconditionally beside node_verdicts.
  add('session_pool_verdicts', tallyText(set.unknown_session_pool_verdicts, (r) => r.verdict));
  add('publish_classes', tallyText(set.unknown_publish_classes, (r) => r.publish_class));
  // Launch-failed receipts are jobs-ledger rows like the verdicts
  // above — no side-ledger join — so their tallies ride unconditionally.
  add('launch_fail_reasons', tallyText(set.unknown_launch_fail_reasons, (r) => r.reason));
  add('launch_fail_classes', tallyText(set.unknown_launch_fail_classes, (r) => r.class));
  add('launch_fail_actions', tallyText(set.unknown_launch_fail_actions, (r) => r.action));
  // Claim lane-override receipts are jobs-ledger rows like the
  // launch-failure receipts — no side-ledger join — so their tallies
  // ride unconditionally. Diagnostic context only: a recorded
  // off-hint dispatch never explains the missing merge verdict.
  if (set.unknown_lane_overrides > 0) {
    const reasons = tallyText(set.unknown_lane_override_reasons, (r) => r.reason);
    parts.push(`lane_overrides=${set.unknown_lane_overrides}` + (reasons === '' ? '' : `(${reasons})`));
  }
  if (set.unknown_lane_blocked > 0) {
    const codes = tallyText(set.unknown_lane_blocked_reasons, (r) => r.reason);
    parts.push(`lane_blocked=${set.unknown_lane_blocked}` + (codes === '' ? '' : `(${codes})`));
  }
  // Claim coverage, cover cites and inferred publish verdicts are
  // jobs-ledger rows like the lane-override tallies — diagnostic
  // context that never explains the missing merge verdict.
  if (set.unknown_claimed > 0) parts.push(`claimed=${set.unknown_claimed}`);
  if (set.unknown_defer_covered > 0) parts.push(`defer_covered=${set.unknown_defer_covered}`);
  if (set.unknown_noop_covered > 0) parts.push(`noop_covered=${set.unknown_noop_covered}`);
  if (set.unknown_publish_inferred > 0) parts.push(`publish_inferred=${set.unknown_publish_inferred}`);
  if (read.merge_events_state === 'read' && set.unknown_merge_queue > 0) {
    const queue = `check_failures:${set.unknown_merge_queue_check_failures},` +
      `required_check_failures:${set.unknown_merge_queue_required_check_failures},` +
      `checks_passed:${set.unknown_merge_queue_checks_passed},` +
      `conflicts:${set.unknown_merge_queue_conflicts},` +
      `retries:${set.unknown_merge_queue_retries},recuts:${set.unknown_merge_queue_recuts}`;
    const blocked = set.unknown_merge_queue_blocked > 0
      ? `blocked:${set.unknown_merge_queue_blocked}` +
        (set.unknown_merge_queue_blocked_reasons.length > 0
          ? `[${set.unknown_merge_queue_blocked_reasons.map((r) => `${r.reason}:${r.jobs}`).join(',')}]` : '') + ','
      : '';
    parts.push(`merge_queue=${set.unknown_merge_queue}(${blocked}${queue})`);
  }
  // The red-master incident join is post-merge breakage evidence on the
  // same standing PR claim: the incident's own record proves the merge
  // landed and broke main, so it reads beside merge_queue as
  // queue-side diagnostic context — never a merge verdict, never a
  // reduction of the unresolved remainder.
  if (read.red_master_state === 'read' && set.unknown_red_masters > 0) {
    parts.push(`red_masters=${set.unknown_red_masters}`);
  }
  if (read.cross_review_state === 'read' && set.unknown_cross_reviews > 0) {
    const verdicts = tallyText(set.unknown_cross_review_verdicts, (r) => r.verdict);
    parts.push(`cross_reviews=${set.unknown_cross_reviews}` + (verdicts === '' ? '' : `(${verdicts})`));
  }
  // Review-load observations join through the same review-signals tail:
  // gate-state tally plus the findings mean over observations that
  // recorded a count — gated on the ledger read like cross_reviews.
  if (read.review_signal_state === 'read' && set.unknown_review_loads > 0) {
    const states = tallyText(set.unknown_review_load_states, (r) => r.state);
    const findings = set.unknown_review_load_findings_known > 0
      ? `,findings_mean:${round(set.unknown_review_load_findings_sum / set.unknown_review_load_findings_known)}`
      : '';
    parts.push(`review_loads=${set.unknown_review_loads}` + (states === '' ? '' : `(${states}${findings})`));
  }
  return `unknown resolution: ${parts.join(' ')}`;
}

/**
 * The fold's fleet-wide usage-capture and repo tallies — the report's
 * `usage coverage:`/`repo mix:` lines. Both cover every folded outcome,
 * known, unknown and unclassified alike, since usage capture and repo
 * identity are not merge evidence: `usage_missing` tallies the finish
 * rows' recorded capture-gap reasons (where usage telemetry is actually
 * broken) and `usage_sources` the measurement paths that supplied the
 * figures, while `repos` tallies the repo labels across the whole
 * retained window — the fleet context a per-group repo mix reads
 * against. Jobs-ledger rows only, so the tallies are real whenever the
 * jobs read succeeded; an empty tally means no outcome carried the
 * field, never a guessed zero, and the clause is omitted entirely when
 * nothing was recorded.
 */
function fleetTalliesText(set: RouterWeightProposalSet): string {
  const parts: string[] = [];
  const missing = tallyText(set.usage_missing, (r) => r.usage_missing);
  const sources = tallyText(set.usage_sources, (r) => r.usage_source);
  if (missing !== '' || sources !== '') {
    parts.push(`usage coverage:${missing === '' ? '' : ` missing=${missing}`}${sources === '' ? '' : ` sources=${sources}`}`);
  }
  const repos = tallyText(set.repos, (r) => r.repo);
  if (repos !== '') parts.push(`repo mix: ${repos}`);
  return parts.length === 0 ? '' : ` Fleet-wide tallies over every folded outcome: ${parts.join('; ')}.`;
}

const NO_CHANGE = 'If the window has rolled forward, the deviation traces to work-class misclassification or lane placement already fixed, or the cause is owner-side — report no-change and name the evidence.';

/** Per-direction hunt text: what a positive or negative held-merge deviation can mean. */
function huntText(proposal: RouterWeightProposal): string {
  return proposal.shift > 0
    ? 'whether the lane genuinely out-merges on this work class — seat quality, harness fit, model strength for the class — or the known cohort clusters in a lucky window, an easy repo mix (the repos tally shows the mix), or work the market classified generously'
    : 'whether the lane under-merges on this work class — provider walls, quota posture, work-class mismatch, or the merge-queue and review friction the evidence signals record — or the cohort is polluted by jobs whose class join came from a stale market decision';
}

/**
 * Every degraded ledger the report's coverage section names, in its
 * own order — a side-ledger tally the resolution line withholds, a
 * per-group evidence signal the fold could not join, or a verdict
 * input (revert coverage) that leaves the proposal itself on partial
 * evidence. Each clause names the ledger's recorded state or cut tail
 * so an absent figure reads as "unread" or "newest bytes only", never
 * as "none recorded" — the report's own coverage rule, extended to
 * every join the prompt's evidence can rest on.
 */
function coverageText(read: RouterOutcomeRead): string {
  const parts: string[] = [];
  if (read.truncated) parts.push('the jobs-ledger read is a bounded newest-bytes tail, so these counts are a lower bound — older outcomes may exist beyond the retained window');
  if (read.eval_state !== 'healthy') {
    parts.push(`the lane-scores eval projection is ${read.eval_state}, so passk evidence is unrecorded`);
  }
  if (read.spend_state !== 'read') {
    parts.push(`the api-spend ledger is ${read.spend_state}, so spend-derived cost_usd evidence is unrecorded`);
  } else if (read.spend_truncated) {
    parts.push('the api-spend read is a bounded newest-bytes tail, so spend-derived costs are withheld — earlier calls may be missing');
  }
  if (read.market_state !== 'read') {
    parts.push(`the work-market ledger is ${read.market_state}, so work_class groups reflect only jobs-ledger work_class fields — market-joined classes are missing, not zero`);
  } else if (read.market_truncated) {
    parts.push('the work-market read is a bounded newest-bytes tail, so work_class joins cover only the newest decisions');
  }
  if (read.empty_tag_state !== 'read') {
    parts.push(`the empty-tags ledger is ${read.empty_tag_state}, so empty-tag tallies are unrecorded`);
  } else if (read.empty_tag_truncated) {
    parts.push('the empty-tags read is a bounded newest-bytes tail, so empty-tag joins cover only the newest bytes');
  }
  if (read.dupcheck_state !== 'read') {
    parts.push(`the dupcheck ledger is ${read.dupcheck_state}, so dupcheck-gate tallies are unrecorded`);
  } else if (read.dupcheck_truncated) {
    parts.push('the dupcheck read is a bounded newest-bytes tail, so dupcheck joins cover only the newest bytes');
  }
  if (read.merge_events_state !== 'read') {
    parts.push(`the merge-events ledger is ${read.merge_events_state}, so merge-queue tallies are unrecorded`);
  } else if (read.merge_events_truncated) {
    parts.push('the merge-events read is a bounded newest-bytes tail, so merge-queue joins cover only the newest bytes');
  }
  if (read.red_master_state !== 'read') {
    parts.push(`the red-master ledger is ${read.red_master_state}, so red-master tallies are unrecorded`);
  } else if (read.red_master_truncated) {
    parts.push('the red-master read is a bounded newest-bytes tail, so red_master joins cover only the newest bytes');
  }
  // Revert coverage decides whether a recorded merge counts as held:
  // a degraded revert join lets reverted merges read as held, so the
  // proposal's own numerator rests on partial evidence — name it.
  if (read.revert_ledger_state !== 'read') {
    parts.push(`the revert-outcomes ledger is ${read.revert_ledger_state}, so scan-detected reverts are unjoined — a reverted merge can read as held`);
  }
  if (read.authority_state === 'broken') {
    parts.push('the authority ledger chain is broken, so revert joins cover only the verified prefix — post-break reverts stay invisible');
  } else if (read.authority_state !== 'read') {
    parts.push(`the authority ledger is ${read.authority_state}, so authority-recorded reverts are unjoined`);
  }
  if (read.reward_state !== 'read') {
    parts.push(`the reward-signals ledger is ${read.reward_state}, so reward-signal evidence is unjoined`);
  } else if (read.reward_truncated) {
    parts.push('the reward-signals read is a bounded newest-bytes tail, so reward-signal joins cover only the newest bytes');
  }
  if (read.launch_cost_state !== 'read') {
    parts.push(`the launch-cost ledger is ${read.launch_cost_state}, so launch resource evidence is unrecorded`);
  } else if (read.launch_cost_truncated) {
    parts.push('the launch-cost read is a bounded newest-bytes tail, so launch_cost joins cover only the newest bytes');
  }
  if (read.cross_review_state !== 'read') {
    parts.push(`the cross-review ledger is ${read.cross_review_state}, so cross-review tallies are unrecorded`);
  } else if (read.cross_review_truncated) {
    parts.push('the cross-review read is a bounded newest-bytes tail, so cross_review joins cover only the newest bytes');
  }
  if (read.review_signal_state !== 'read') {
    parts.push(`the review-signals ledger is ${read.review_signal_state}, so review-load tallies are unrecorded`);
  } else if (read.review_signal_truncated) {
    parts.push('the review-signals read is a bounded newest-bytes tail, so review_load joins cover only the newest bytes');
  }
  return parts.length === 0 ? '' : ` Coverage: ${parts.join('; ')}.`;
}

function routerWeightsPrompt(proposal: RouterWeightProposal, read: RouterOutcomeRead, set: RouterWeightProposalSet): string {
  const reverted = proposal.reverted_n > 0 ? `, ${proposal.reverted_n} recorded as reverted (known evidence, never held)` : '';
  const evidence = evidenceText(proposal.evidence);
  return [
    `Phantom's outcome fold proposes a router weight for work_class '${proposal.work_class}' on lane '${proposal.lane}': the group's held-merge rate moved the assumed ${proposal.baseline_weight} baseline to ${proposal.proposed_weight} (shift ${proposal.shift > 0 ? '+' : ''}${proposal.shift}) over ${proposal.known_n} known outcomes${reverted} — the self-improvement work this backlog exists for.`,
    '',
    `Each proposal is the fold's own verdict that this (work_class, lane) group's recorded held-merge rate departs from neutral over the retained outcome window. Every baseline is the fold's assumed 0.5 — no weights.json or weight consumer exists in the tree today, so 'proposed' records the departure, not a stored weight that should move.${evidence === '' ? '' : ` Recorded evidence on the same cohort: ${evidence}.`} ${resolutionText(set, read)}${fleetTalliesText(set)}${coverageText(read)}`,
    '',
    `Reproduce the fold read-only with \`phm fleet router-weights --json\` (or --runs-dir <dir>): it folds metrics/jobs.jsonl outcomes per (work_class, lane) — the lane the job actually ran on, the class from its newest work-market route_decision row or an explicit jobs-row field — joined with api-spend costs, merge-events queue history, cross-review verdicts, launch-cost, empty-tag and reward-signal evidence under the same bounded tails. Groups below the evidence floor are refused and keep their baseline; merged:null outcomes count as unknown, never as failures.`,
    '',
    `Find which side owns the deviation: ${huntText(proposal)}. If the evidence is sound and the fleet warrants it, the work is wiring a bounded, documented weight source into the routing/market decision path in src/core — the proposal math in src/core/router/weight-proposals.ts and the outcome fold in src/core/router/outcomes.ts are the inputs; contrib/mac dispatch machinery is pinned ops code, report rather than edit live. If the deviation is noise, already handled, or owner-side — ${NO_CHANGE}`,
  ].join('\n');
}

function routerWeightsItem(proposal: RouterWeightProposal, repo: string, read: RouterOutcomeRead, set: RouterWeightProposalSet): CloudBacklogItem {
  const id = `fleet-router-weights-${createHash('sha256').update(`router-weights:${proposal.work_class}:${proposal.lane}`).digest('hex').slice(0, 16)}`;
  const direction = proposal.shift > 0 ? 'above' : 'below';
  const title = `Router weight evidence: ${proposal.work_class}/${proposal.lane} held-merge rate ${direction} neutral over ${proposal.known_n} outcomes`
    .slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt: routerWeightsPrompt(proposal, read, set),
    area: 'router-weights',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for material outcome-driven router-weight proposals.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function routerWeightBacklogItems(opts: RouterWeightsItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling jobs-ledger feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a relative or
    // empty env value is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const read = await readRouterOutcomes({
      runsDir,
      ...(opts.ashlarDir !== undefined ? { ashlarDir: opts.ashlarDir } : {}),
      ...(opts.authorityEvidence !== undefined ? { authorityEvidence: opts.authorityEvidence } : {}),
    });
    // 'read' is the only trustworthy state: every other ledger state is
    // an unknown outcome set, and unknown never becomes a proposal.
    if (read.state !== 'read') return [];
    const set = proposeRouterWeights(read.outcomes, {
      ...(opts.minSamples !== undefined ? { minSamples: opts.minSamples } : {}),
      ...(opts.maxShift !== undefined ? { maxShift: opts.maxShift } : {}),
    });
    const minShift = opts.minShift ?? ROUTER_WEIGHTS_MIN_SHIFT;
    const limit = Math.max(1, Math.min(opts.limit ?? ROUTER_WEIGHTS_MAX_ITEMS, ROUTER_WEIGHTS_ITEM_HARD_MAX));
    return set.proposals
      .filter((p) => p.status === 'proposed' && Math.abs(p.shift) >= minShift)
      .sort((a, b) => Math.abs(b.shift) - Math.abs(a.shift)
        || b.known_n - a.known_n
        || a.work_class.localeCompare(b.work_class)
        || a.lane.localeCompare(b.lane))
      .slice(0, limit)
      .map((p) => routerWeightsItem(p, repo, read, set));
  } catch {
    return [];
  }
}
