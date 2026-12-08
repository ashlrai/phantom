/**
 * `phm fleet router-weights [--runs-dir <absolute dir>] [--json]` — advisory per-work-class router-weight
 * proposals from recorded outcomes (metrics/jobs.jsonl joined with the bounded side ledgers
 * api-spend/work-market/empty-tags/merge-events/launch-cost plus the reward-signal substrate, the
 * cross-review verdict journal and the outside-PR outcome journal under the runs dir, and the fleet
 * controller's recorded lane-quality verdicts under the ASHLR home root / runs queue). Read-only: never
 * writes weights.json and never changes routing. Logic lives in src/core/router/weight-proposals.ts;
 * this file parses argv and renders.
 * Exit: 0 for a bounded read (proposals or an insufficient-evidence refusal); 1 when the ledger is missing,
 * unreadable, not a file or oversized (reported as unavailable, never as an empty success); 2 for usage.
 */
import { isAbsolute } from 'node:path';

import {
  COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS,
  readOutsidePrCommunitySeats,
  type CommunityAreaOutcome,
  type CommunitySeatOutcome,
  type OutsidePrCommunitySeatsRead,
} from '../core/router/community-seats.js';
import { readControllerQuality, type ControllerQualityRead, type ControllerQualityReceipt } from '../core/router/controller-quality.js';
import { readRouterOutcomes, type RouterOutcomeRead } from '../core/router/outcomes.js';
import { readLatestWeightReplay, type WeightReplayJournalRead, type WeightReplayRow } from '../core/router/weight-replay-sync.js';
import { buildRouterWeightProposalReport, type RouterWeightEvidence, type RouterWeightProposalReport } from '../core/router/weight-proposals.js';

export const FLEET_ROUTER_WEIGHTS_USAGE =
  'Usage: phm fleet router-weights [--runs-dir <absolute dir>] [--json]\n' +
  'Advisory only. Reads <runs-dir>/metrics/jobs.jsonl (default ASHLR_RUNS_DIR, then ~/.ashlr-runs) plus the bounded ' +
  'side ledgers (api-spend/work-market/empty-tags/merge-events/red-master/launch-cost) plus the reward-signal ledger ' +
  '(<ashlr>/metrics/reward-signals.jsonl), the cross-review verdict journal (<ashlr>/fleet/cross-review.jsonl), ' +
  'the outside-PR outcome journal (<runs-dir>/metrics/outside-pr-outcomes.jsonl, folded into per-agent community-seat ' +
  'tallies — merge verdicts plus closed-without-merge counts, open→merge/open→close latency, review, CI and diff-size ' +
  'evidence; outside PRs carry no lane/work_class ' +
  'and never enter the proposals) and the fleet controller\'s ' +
  'recorded lane-quality verdicts in <runs-dir>/queue/fleet-controller.json. ' +
  'Proposes bounded weight shifts per work_class/lane from held-merge outcomes (20 known outcomes required, ' +
  'shifts capped at 0.1; merges recorded as reverted never count as held). Writes nothing and changes no ' +
  'live routing. Exit 0 for a read, 1 for an unavailable ledger, 2 for usage.';

function parseArgs(args: string[]): { runsDir?: string; json: boolean } | null {
  const parsed: { runsDir?: string; json: boolean } = { json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !parsed.json) parsed.json = true;
    else if (arg === '--runs-dir' && parsed.runsDir === undefined) {
      const value = args[++i];
      if (value === undefined || !isAbsolute(value)) return null;
      parsed.runsDir = value;
    } else return null;
  }
  return parsed;
}

/** Compact `name=value(known)` evidence suffix; only signals with recorded coverage appear. */
function evidenceSuffix(e: RouterWeightEvidence): string {
  const parts: string[] = [];
  if (e.ci_first_pass_rate !== null) parts.push(`ci_first_pass=${e.ci_first_pass_rate}(${e.ci_first_pass_known})`);
  if (e.cross_review !== null) {
    const c = e.cross_review;
    parts.push(`cross_review=${c.approve + c.reject + c.failed + c.skipped}(${e.cross_review_known})` +
      `(approve:${c.approve},reject:${c.reject},failed:${c.failed},skipped:${c.skipped})`);
  }
  if (e.review_load !== null) {
    const r = e.review_load;
    parts.push(`review_load=${e.review_load_known}` +
      `(triggered:${r.triggered},refused:${r.refused}` +
      (r.findings_mean !== null ? `,findings:${r.findings_mean}` : '') + ')');
  }
  if (e.cost_usd_mean !== null) parts.push(`cost_usd=${e.cost_usd_mean}(${e.cost_known})`);
  if (e.acus_mean !== null) parts.push(`acus=${e.acus_mean}(${e.acus_known})`);
  if (e.pool_pct_used_mean !== null) parts.push(`pool_pct_used=${e.pool_pct_used_mean}(${e.pool_pct_used_known})`);
  if (e.modeled_cost_usd_mean !== null) parts.push(`modeled_cost_usd=${e.modeled_cost_usd_mean}(${e.modeled_cost_known})`);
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
    if (e.launch_mem_free_pct_mean !== null) host.push(`free_pct:${e.launch_mem_free_pct_mean}(${e.launch_mem_free_known})`);
    if (e.launch_swap_gb_mean !== null) host.push(`swap_gb:${e.launch_swap_gb_mean}(${e.launch_swap_known})`);
    host.push(`pressured:${e.launch_pressured}`);
    parts.push(`launch_host=${host.join(',')}`);
  }
  if (e.launch_failures_known > 0) {
    const bits: string[] = [];
    if (e.launch_fail_reasons !== null && e.launch_fail_reasons.length > 0) {
      bits.push(`reasons:${e.launch_fail_reasons.map(r => `${r.reason}:${r.jobs}`).join(',')}`);
    }
    if (e.launch_fail_classes !== null && e.launch_fail_classes.length > 0) {
      bits.push(`classes:${e.launch_fail_classes.map(r => `${r.class}:${r.jobs}`).join(',')}`);
    }
    if (e.launch_fail_actions !== null && e.launch_fail_actions.length > 0) {
      bits.push(`actions:${e.launch_fail_actions.map(r => `${r.action}:${r.jobs}`).join(',')}`);
    }
    if (e.launch_fail_attempt_mean !== null) bits.push(`attempt_mean:${e.launch_fail_attempt_mean}(${e.launch_fail_attempt_known})`);
    parts.push(`launch_fail=${e.launch_failures_known}` + (bits.length > 0 ? `(${bits.join(',')})` : ''));
  }
  if (e.wall_s_mean !== null) parts.push(`wall_s=${e.wall_s_mean}(${e.wall_known})`);
  if (e.ttm_s_mean !== null) parts.push(`ttm_s=${e.ttm_s_mean}(${e.ttm_known})`);
  if (e.queue_wait_s_mean !== null) parts.push(`queue_wait_s=${e.queue_wait_s_mean}(${e.queue_wait_known})`);
  if (e.ci_wall_s_mean !== null) parts.push(`ci_wall_s=${e.ci_wall_s_mean}(${e.ci_wall_known})`);
  if (e.publish_wait_s_mean !== null) parts.push(`publish_wait_s=${e.publish_wait_s_mean}(${e.publish_wait_known})`);
  if (e.lane_blocked_known > 0 && e.lane_blocked_reasons !== null) {
    parts.push(`lane_blocked=${e.lane_blocked_known}(${e.lane_blocked_reasons.map(r => `${r.reason}:${r.jobs}`).join(',')})`);
  }
  if (e.tokens_total_mean !== null) parts.push(`tokens_total=${e.tokens_total_mean}(${e.tokens_known})`);
  if (e.token_mix_known > 0) {
    parts.push(`token_mix=${e.token_mix_known}` +
      `(fresh:${e.token_fresh_input_share_mean},cache_read:${e.token_cache_read_share_mean},` +
      `cache_write:${e.token_cache_write_share_mean},output:${e.token_output_share_mean})`);
  }
  if (e.diff_files_mean !== null) parts.push(`diff_files=${e.diff_files_mean}(${e.diff_files_known})`);
  if (e.diff_lines_mean !== null) parts.push(`diff_lines=${e.diff_lines_mean}(${e.diff_lines_known})`);
  if (e.passk_mean !== null) parts.push(`passk=${e.passk_mean}(${e.passk_known})`);
  if (e.lane_overrides_known > 0 && e.lane_override_reasons !== null) {
    parts.push(`lane_overrides=${e.lane_overrides_known}(${e.lane_override_reasons.map(r => `${r.reason}:${r.jobs}`).join(',')})`);
  }
  if (e.market_rejected_known > 0) {
    parts.push(`market_rejected=${e.market_rejected_known}` +
      (e.market_rejected_reasons !== null && e.market_rejected_reasons.length > 0
        ? `(${e.market_rejected_reasons.map(r => `${r.reason}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.market_decisions_known > 0) {
    parts.push(`market_lane=${e.market_decisions_known}` +
      `(chosen:${e.market_lane_known},agree:${e.market_lane_agree},diverge:${e.market_lane_diverge},none:${e.market_lane_none}` +
      (e.market_lanes !== null && e.market_lanes.length > 0
        ? `,lanes:${e.market_lanes.map(l => `${l.lane}:${l.jobs}`).join(',')}` : '') + ')');
  }
  if (e.market_preferred_known > 0 && e.market_preferred !== null) {
    parts.push(`market_preferred=${e.market_preferred_known}` +
      `(${e.market_preferred.map(l => `${l.lane}:${l.jobs}`).join(',')})`);
  }
  if (e.market_overrides_known > 0) {
    parts.push(`market_overrides=${e.market_overrides_known}` +
      (e.market_override_reasons !== null && e.market_override_reasons.length > 0
        ? `(${e.market_override_reasons.map(r => `${r.reason}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.market_reasons_known > 0 && e.market_reasons !== null) {
    parts.push(`market_reasons=${e.market_reasons_known}` +
      `(${e.market_reasons.map(r => `${r.reason}:${r.jobs}`).join(',')})`);
  }
  if (e.market_view_known > 0 && e.market_view !== null) {
    const v = e.market_view;
    const figures: string[] = [];
    if (v.utilization_mean !== null) figures.push(`util:${v.utilization_mean}(${v.utilization_known})`);
    if (v.empty_rate_mean !== null) figures.push(`empty_rate:${v.empty_rate_mean}(${v.empty_rate_known})`);
    if (v.yield_rate_mean !== null) figures.push(`yield_rate:${v.yield_rate_mean}(${v.yield_rate_known})`);
    if (v.latency_s_mean !== null) figures.push(`latency_s:${v.latency_s_mean}(${v.latency_known})`);
    if (v.postures.length > 0) figures.push(`postures:${v.postures.map(p => `${p.posture}:${p.jobs}`).join(',')}`);
    if (v.cost_classes.length > 0) figures.push(`cost_classes:${v.cost_classes.map(c => `${c.cost_class}:${c.jobs}`).join(',')}`);
    parts.push(`market_view=${e.market_view_known}` + (figures.length > 0 ? `(${figures.join(',')})` : ''));
  }
  if (e.handoff_known > 0) {
    parts.push(`handoff=${e.handoff_known}` +
      (e.handoff_triggers !== null && e.handoff_triggers.length > 0
        ? `(${e.handoff_triggers.map(r => `${r.trigger}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.provider_wall_known > 0) {
    parts.push(`provider_wall=${e.provider_wall_known}` +
      (e.provider_wall_triggers !== null && e.provider_wall_triggers.length > 0
        ? `(${e.provider_wall_triggers.map(r => `${r.trigger}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.pool_known > 0) {
    parts.push(`pool=${e.pool_known}` +
      (e.pool_kinds !== null && e.pool_kinds.length > 0
        ? `(${e.pool_kinds.map(r => `${r.kind}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.pool_mem_free_known > 0 || e.pool_swap_known > 0) {
    const host: string[] = [];
    if (e.pool_mem_free_pct_mean !== null) host.push(`free_pct:${e.pool_mem_free_pct_mean}(${e.pool_mem_free_known})`);
    if (e.pool_swap_gb_mean !== null) host.push(`swap_gb:${e.pool_swap_gb_mean}(${e.pool_swap_known})`);
    host.push(`pressured:${e.pool_pressured}`);
    parts.push(`pool_host=${host.join(',')}`);
  }
  if (e.node_outcomes_known > 0) {
    parts.push(`node=${e.node_outcomes_known}` +
      (e.node_verdicts !== null && e.node_verdicts.length > 0
        ? `(${e.node_verdicts.map(r => `${r.verdict}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.session_pool_outcomes_known > 0) {
    parts.push(`session_pool=${e.session_pool_outcomes_known}` +
      (e.session_pool_verdicts !== null && e.session_pool_verdicts.length > 0
        ? `(${e.session_pool_verdicts.map(r => `${r.verdict}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.recovery_children_known > 0) {
    parts.push(`recovery_children=${e.recovery_children_known}` +
      (e.recovery_reasons !== null && e.recovery_reasons.length > 0
        ? `(${e.recovery_reasons.map(r => `${r.reason}:${r.jobs}`).join(',')})` : ''));
  }
  if (e.spawned_recovery_known > 0) parts.push(`spawned_recovery=${e.spawned_recovery_known}`);
  if (e.red_master_known > 0) {
    parts.push(`red_master=${e.red_master_known}` +
      `(unresolved:${e.red_master_unresolved},minutes_to_fix:${e.red_master_minutes_to_fix_mean ?? 'unknown'})`);
  }
  if (e.merge_queue_known > 0) {
    parts.push(`merge_queue=${e.merge_queue_known}` +
      (e.merge_queue_blocked_reasons !== null && e.merge_queue_blocked_reasons.length > 0
        ? `(blocked:${e.merge_queue_blocked_known}[${e.merge_queue_blocked_reasons.map(r => `${r.reason}:${r.jobs}`).join(',')}],` +
          `check_failures:${e.merge_queue_check_failures_known},required_check_failures:${e.merge_queue_required_check_failures_known},` +
          `checks_passed:${e.merge_queue_checks_passed_known},conflicts:${e.merge_queue_conflicts_known},` +
          `retries:${e.merge_queue_retries_known},recuts:${e.merge_queue_recuts_known})`
        : `(check_failures:${e.merge_queue_check_failures_known},required_check_failures:${e.merge_queue_required_check_failures_known},` +
          `checks_passed:${e.merge_queue_checks_passed_known},conflicts:${e.merge_queue_conflicts_known},` +
          `retries:${e.merge_queue_retries_known},recuts:${e.merge_queue_recuts_known})`));
  }
  if (e.repos_known > 0 && e.repos !== null) {
    parts.push(`repos=${e.repos_known}(${e.repos.map(r => `${r.repo}:${r.jobs}`).join(',')})`);
  }
  if (e.models_known > 0 && e.models !== null) {
    parts.push(`models=${e.models_known}(${e.models.map(m => `${m.model}:${m.jobs}`).join(',')})`);
  }
  if (e.tiers_known > 0 && e.tiers !== null) {
    parts.push(`tiers=${e.tiers_known}(${e.tiers.map(t => `${t.tier}:${t.jobs}`).join(',')})`);
  }
  if (e.sublanes_known > 0 && e.sublanes !== null) {
    parts.push(`sublanes=${e.sublanes_known}(${e.sublanes.map(s => `${s.sublane}:${s.jobs}`).join(',')})`);
  }
  if (e.batch_members_known > 0) {
    parts.push(`batch=${e.batch_members_known}` +
      `(sized:${e.batch_size_known}` +
      (e.batch_size_mean !== null ? `,size_mean:${e.batch_size_mean}` : '') + ')');
  }
  if (e.areas_known > 0 && e.areas !== null) {
    parts.push(`areas=${e.areas_known}(${e.areas.map(a => `${a.area}:${a.jobs}`).join(',')})`);
  }
  if (e.experiment_arms_known > 0 && e.experiment_arms !== null) {
    parts.push(`experiment_arms=${e.experiment_arms_known}` +
      `(${e.experiment_arms.map(a => `${a.ab ?? '-'}/${a.arm ?? '-'}:${a.jobs}`).join(',')})`);
  }
  return parts.length === 0 ? '' : ` evidence ${parts.join(' ')}`;
}

/** One compact text rendering of a validated route.quality.v1 receipt; nulls print as unknown. */
function qualityReceiptLine(r: ControllerQualityReceipt): string {
  const num = (v: number | null): string => v === null ? 'unknown' : String(v);
  const parts = [
    `weight ${num(r.from)}->${num(r.to)}`,
    `score=${num(r.score)}`,
    `resolved=${num(r.resolved)}`,
  ];
  if (r.ci_adverse_delta !== null) parts.push(`ci_adverse=${r.ci_adverse_delta}`);
  parts.push(`reason=${r.reason ?? 'unknown'}`, `mode=${r.mode ?? 'unknown'}`);
  if (r.decided_at !== null) parts.push(`decided_at=${r.decided_at}`);
  if (r.target_from !== null || r.target_to !== null) parts.push(`target ${num(r.target_from)}->${num(r.target_to)}`);
  return `  ${r.lane}: ${parts.join(' ')}`;
}

/**
 * One compact text rendering of a community-seat tally; agent null prints
 * as the unattributed bucket. Latency, review, CI, diff-size and closure
 * latency tallies print 'unknown' when their journaled-evidence
 * denominator is empty — rows written before the fields existed never
 * read as zero reviews, zero CI, zero minutes, empty diffs or zero
 * open→close latency. `closed` counts in-window outside PRs closed
 * without merging (superseded close→reopen→merge closures excluded);
 * cttc and the closure review/CI/diff tallies print only when the seat
 * recorded closures, each 'unknown' when no closure carried the field.
 */
function seatLine(s: CommunitySeatOutcome): string {
  const ttm = s.ttm_known === 0 ? 'unknown' : `${s.ttm_minutes_mean}m mean over ${s.ttm_known} merges`;
  const cttc = s.closed === 0 ? ''
    : ` cttc=${s.closed_ttc_known === 0 ? 'unknown' : `${s.closed_ttc_minutes_mean}m mean over ${s.closed_ttc_known} closures`}`;
  const creviews = s.closed === 0 ? ''
    : ` creviews=${s.closed_reviews_known === 0 ? 'unknown'
      : `${s.closed_reviewed} reviewed/${s.closed_unreviewed} unreviewed/${s.closed_approved} approved/${s.closed_changes_requested} changes-requested/${s.closed_review_required} review-required over ${s.closed_reviews_known} closures`}`;
  const cci = s.closed === 0 ? ''
    : ` cci=${s.closed_ci_known === 0 ? 'unknown'
      : `${s.closed_ci_passed} green/${s.closed_ci_failed} red/${s.closed_ci_pending} pending/${s.closed_ci_none} no-checks over ${s.closed_ci_known} closures`}`;
  const cdiff = s.closed === 0 ? ''
    : ` cdiff=${s.closed_diff_known === 0 ? 'unknown'
      : `${s.closed_diff_lines_mean} lines/${s.closed_diff_files_mean} files mean over ${s.closed_diff_known} closures`}`;
  const reviews = s.reviews_known === 0 ? 'unknown'
    : `${s.reviewed} reviewed/${s.unreviewed} unreviewed/${s.approved} approved/${s.changes_requested} changes-requested/${s.review_required} review-required over ${s.reviews_known} merges`;
  const ci = s.ci_known === 0 ? 'unknown'
    : `${s.ci_passed} green/${s.ci_failed} red/${s.ci_pending} pending/${s.ci_none} no-checks over ${s.ci_known} merges`;
  const diff = s.diff_known === 0 ? 'unknown'
    : `${s.diff_lines_mean} lines/${s.diff_files_mean} files mean over ${s.diff_known} merges`;
  const durability = s.durability.rate === null ? 'unknown' : `${(s.durability.rate * 100).toFixed(1)}% over ${s.durability.resolved} resolved`;
  return `  ${s.agent ?? 'unattributed'}${s.model !== null ? `/${s.model}` : ''}: prs=${s.prs} reverted=${s.reverted} kept=${s.kept} unknown=${s.unknown} durability=${durability} closed=${s.closed}${cttc}${creviews}${cci}${cdiff} repos=${s.repos} ttm=${ttm} reviews=${reviews} ci=${ci} diff=${diff}`;
}

/**
 * One compact text rendering of a community area tally; the cell
 * aggregates every seat's submissions touching the recorded label, so
 * per-label prs can sum past the seat merge total — the counts are
 * "touching" tallies, not a partition.
 */
function areaLine(a: CommunityAreaOutcome): string {
  return `    ${a.area}: prs=${a.prs} kept=${a.kept} reverted=${a.reverted} unknown=${a.unknown} closed=${a.closed} agents=${a.agents}`;
}

/**
 * The community-seat section: per attributed-agent outside-PR tallies
 * when the journal read, the per-area tallies the same submissions'
 * journaled file-path labels fold into, a coverage line for degraded
 * states, nothing when the caller supplied no read ('unreported').
 */
function communitySeatLines(report: RouterWeightProposalReport): string[] {
  if (report.community_seats_state === 'unreported') return [];
  if (report.community_seats_state !== 'read') {
    return [`community-seat coverage: outside-pr-outcomes.jsonl ${report.community_seats_state}; no community-seat evidence joined`];
  }
  const lines = [
    `community seats (outside-pr-outcomes.jsonl, ${report.community_seats_window_days}d window; advisory context — outside PRs carry no lane/work_class and never enter the (work_class, lane) proposals; agent is recorded attribution — branch/login convention or the body's declared "Agent used:" line — model/<label> is the seat's single declared model aside, author-declared evidence never a gh-verified claim):`,
    ...(report.community_seats !== null && report.community_seats.length === 0
      ? ['  no outside merges or closures journaled inside the window']
      : (report.community_seats ?? []).map(seatLine)),
  ];
  const areas = report.community_seats_areas;
  if (areas !== null) {
    if (areas.cells.length > 0) {
      lines.push('  community areas (journaled file-path labels; a submission touching several areas counts once per label):');
      for (const a of areas.cells) lines.push(areaLine(a));
    }
    const areaUnknown = areas.unknown ?? 0;
    const areaEmpty = areas.empty ?? 0;
    if (areas.cells.length > 0 || areaUnknown > 0 || areaEmpty > 0) {
      lines.push(`  area coverage: ${areaUnknown} submission(s) carried no area evidence, ${areaEmpty} recorded no directory surface`);
    }
  }
  const coverage = report.community_seats_coverage;
  if (report.community_seats_truncated) {
    lines.push('  community-seat coverage: retained tail only; seat counts cover the newest bytes');
  }
  if ((report.community_seats_ignored ?? 0) > 0) {
    lines.push(`  community-seat coverage: ${report.community_seats_ignored} journal lines failed validation and were not joined`);
  }
  if (coverage !== null) {
    if (coverage.source_state !== 'healthy') {
      lines.push(`  community-seat coverage: newest scan row reports sourceState '${coverage.source_state}'`);
    }
    if (coverage.revert_ledger !== 'read') {
      lines.push(`  community-seat coverage: the standing revert ledger read as '${coverage.revert_ledger}' — 'unknown' verdicts never count toward kept or reverted`);
    }
    if (coverage.degraded_repos.length > 0) {
      lines.push(`  community-seat coverage: partial repo reads: ${coverage.degraded_repos.join(', ')}`);
    }
  }
  return lines;
}

/**
 * The recorded weight-replay verdict beside the proposals it evaluates:
 * `phm fleet router-weights` prints the newest router.weight-replay.v1 row
 * the daemon's weight-replay-sync job journaled — the in-sample comparison
 * of the learned weight table against the logged routing on the same
 * outcome fold. Null-valued metrics print 'unknown', never 0.
 */
function replayLine(row: WeightReplayRow): string {
  const num = (v: number | null): string => v === null ? 'unknown' : String(v);
  const w = row.policies.weights;
  const l = row.policies.logged;
  const coverage = `changed=${w.coverage.changed} unobserved=${w.coverage.unobserved} observed=${w.coverage.observed} held=${w.coverage.held} pending=${w.coverage.pending}`;
  return `replay ${row.at}: dataset jobs=${row.dataset.jobs} outcomes=${JSON.stringify(row.dataset.outcomes)} ` +
    `weight_table=${row.proposals.weight_table.length} — ` +
    `weights mergeRate=${num(w.mergeRate.value)}(n=${w.mergeRate.n}) cost/merge=${num(w.costPerMergedPrUsd.value)} ` +
    `vs logged mergeRate=${num(l.mergeRate.value)}(n=${l.mergeRate.n}) cost/merge=${num(l.costPerMergedPrUsd.value)}; ` +
    `${coverage}; in-sample evidence_sha=${row.evidence_sha.slice(0, 12)} (weights fit the same window they were computed from — an upper bound, not held-out proof)`;
}

/** Text coverage lines for the replay journal's read state; silent on a clean read with a row. */
function replayCoverageLines(read: WeightReplayJournalRead): string[] {
  if (read.state === 'missing') return [];
  if (read.state !== 'read') {
    return [`replay coverage: router-weight-replay.jsonl ${read.state}; no recorded replay verdict`];
  }
  if (read.row === null) {
    return ['replay coverage: router-weight-replay.jsonl read but no valid router.weight-replay.v1 rows'];
  }
  return [replayLine(read.row)];
}

function proposalLines(report: RouterWeightProposalReport): string[] {
  const header = `router weight proposals status=${report.status} ledger=${report.ledger.state} eval=${report.eval_state} spend=${report.spend_state} market=${report.market_state} empty_tags=${report.empty_tag_state} merge_events=${report.merge_events_state} red_master=${report.red_master_state} reward=${report.reward_state} launch_cost=${report.launch_cost_state} cross_review=${report.cross_review_state} review_signal=${report.review_signal_state} job_cost=${report.job_cost_state} controller_quality=${report.controller_quality_state} community_seats=${report.community_seats_state} truncated=${report.truncated} as_of=${report.as_of} ` +
    'advisory-only: not applied to routing or weights.json';
  if (report.status === 'unavailable') {
    return [header, `unavailable: ledger state=${report.ledger.state}; no proposals were computed`, `ledger ${report.ledger.path}`, ...communitySeatLines(report)];
  }
  const counts = `known=${report.known_outcomes} unknown=${report.unknown_outcomes} unclassified=${report.unclassified_outcomes} ` +
    `min_samples=${report.bounds.min_samples} max_shift=${report.bounds.max_shift}`;
  const resolution = report.unknown_unresolved === null ? [] : [
    `unknown resolution: empty=${report.unknown_empty} diff=${report.unknown_diff} nonzero_exit=${report.unknown_nonzero_exit} skipped=${report.unknown_skipped} deferred=${report.unknown_deferred} noop=${report.unknown_noop} handoffs=${report.unknown_handoffs} provider_walls=${report.unknown_provider_walls} node_outcomes=${report.unknown_node_outcomes} session_pool_completed=${report.unknown_session_pool_completed} publish_verdicts=${report.unknown_publish_verdicts} launch_failures=${report.unknown_launch_failures} unresolved=${report.unknown_unresolved}` +
      (report.unknown_failure_classes !== null && report.unknown_failure_classes.length > 0
        ? ` failure_classes=${report.unknown_failure_classes.map(c => `${c.failure_class}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_empty_classes !== null && report.unknown_empty_classes.length > 0
        ? ` empty_classes=${report.unknown_empty_classes.map(c => `${c.empty_class}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_task_outcomes !== null && report.unknown_task_outcomes.length > 0
        ? ` task_outcomes=${report.unknown_task_outcomes.map(c => `${c.task_outcome}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_skip_reasons !== null && report.unknown_skip_reasons.length > 0
        ? ` skip_reasons=${report.unknown_skip_reasons.map(c => `${c.reason}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_defer_reasons !== null && report.unknown_defer_reasons.length > 0
        ? ` defer_reasons=${report.unknown_defer_reasons.map(c => `${c.reason}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_noop_reasons !== null && report.unknown_noop_reasons.length > 0
        ? ` noop_reasons=${report.unknown_noop_reasons.map(c => `${c.reason}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_empty_tags !== null && report.unknown_empty_tags.length > 0
        ? ` empty_tags=${report.unknown_empty_tags.map(c => `${c.tag}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_market_reasons !== null && report.unknown_market_reasons.length > 0
        ? ` market_reasons=${report.unknown_market_reasons.map(c => `${c.reason}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_market_rejected !== null && report.unknown_market_rejected > 0
        ? ` market_rejected=${report.unknown_market_rejected}` +
          (report.unknown_market_rejected_reasons !== null && report.unknown_market_rejected_reasons.length > 0
            ? `(${report.unknown_market_rejected_reasons.map(c => `${c.reason}:${c.jobs}`).join(',')})` : '')
        : '') +
      // The market's lane-level routing intent for the same cohort:
      // chosen-lane tally split by whether the job ran where the market
      // picked it, the declared preferred lanes, and the market's own
      // override verdicts — the decision-side sibling of lane_overrides.
      (((report.unknown_market_lane_agree ?? 0) + (report.unknown_market_lane_diverge ?? 0)) > 0
        ? ` market_lane=${(report.unknown_market_lane_agree ?? 0) + (report.unknown_market_lane_diverge ?? 0)}` +
          `(agree:${report.unknown_market_lane_agree},diverge:${report.unknown_market_lane_diverge}` +
          (report.unknown_market_lanes !== null && report.unknown_market_lanes.length > 0
            ? `,lanes:${report.unknown_market_lanes.map(c => `${c.lane}:${c.jobs}`).join(',')}` : '') + ')'
        : '') +
      (report.unknown_market_preferred !== null && report.unknown_market_preferred.length > 0
        ? ` market_preferred=${report.unknown_market_preferred.map(c => `${c.lane}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_market_overrides !== null && report.unknown_market_overrides > 0
        ? ` market_overrides=${report.unknown_market_overrides}` +
          (report.unknown_market_override_reasons !== null && report.unknown_market_override_reasons.length > 0
            ? `(${report.unknown_market_override_reasons.map(c => `${c.reason}:${c.jobs}`).join(',')})` : '')
        : '') +
      (report.unknown_handoff_triggers !== null && report.unknown_handoff_triggers.length > 0
        ? ` handoff_triggers=${report.unknown_handoff_triggers.map(c => `${c.trigger}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_handoff_lanes !== null && report.unknown_handoff_lanes.length > 0
        ? ` handoff_lanes=${report.unknown_handoff_lanes.map(c => `${c.lane}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_handoff_targets !== null && report.unknown_handoff_targets.length > 0
        ? ` handoff_targets=${report.unknown_handoff_targets.map(c => `${c.target}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_provider_wall_triggers !== null && report.unknown_provider_wall_triggers.length > 0
        ? ` provider_wall_triggers=${report.unknown_provider_wall_triggers.map(c => `${c.trigger}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_provider_wall_lanes !== null && report.unknown_provider_wall_lanes.length > 0
        ? ` provider_wall_lanes=${report.unknown_provider_wall_lanes.map(c => `${c.lane}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_provider_wall_patterns !== null && report.unknown_provider_wall_patterns.length > 0
        ? ` provider_wall_patterns=${report.unknown_provider_wall_patterns.map(c => `${c.pattern}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_pool_throttles !== null && report.unknown_pool_throttles > 0
        ? ` pool_throttles=${report.unknown_pool_throttles}` +
          (report.unknown_pool_kinds !== null && report.unknown_pool_kinds.length > 0
            ? `(${report.unknown_pool_kinds.map(c => `${c.kind}:${c.jobs}`).join(',')})` : '')
        : '') +
      (report.unknown_node_verdicts !== null && report.unknown_node_verdicts.length > 0
        ? ` node_verdicts=${report.unknown_node_verdicts.map(c => `${c.verdict}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_session_pool_verdicts !== null && report.unknown_session_pool_verdicts.length > 0
        ? ` session_pool_verdicts=${report.unknown_session_pool_verdicts.map(c => `${c.verdict}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_merge_queue !== null && report.unknown_merge_queue > 0
        ? ` merge_queue=${report.unknown_merge_queue}` +
          (report.unknown_merge_queue_blocked !== null && report.unknown_merge_queue_blocked > 0
            ? `(blocked:${report.unknown_merge_queue_blocked}` +
              (report.unknown_merge_queue_blocked_reasons !== null && report.unknown_merge_queue_blocked_reasons.length > 0
                ? `[${report.unknown_merge_queue_blocked_reasons.map(c => `${c.reason}:${c.jobs}`).join(',')}]` : '') +
              `,check_failures:${report.unknown_merge_queue_check_failures},` +
              `required_check_failures:${report.unknown_merge_queue_required_check_failures},` +
              `checks_passed:${report.unknown_merge_queue_checks_passed},` +
              `conflicts:${report.unknown_merge_queue_conflicts},` +
              `retries:${report.unknown_merge_queue_retries},recuts:${report.unknown_merge_queue_recuts})`
            : `(check_failures:${report.unknown_merge_queue_check_failures},` +
              `required_check_failures:${report.unknown_merge_queue_required_check_failures},` +
              `checks_passed:${report.unknown_merge_queue_checks_passed},` +
              `conflicts:${report.unknown_merge_queue_conflicts},` +
              `retries:${report.unknown_merge_queue_retries},recuts:${report.unknown_merge_queue_recuts})`)
        : '') +
      (report.unknown_red_masters !== null && report.unknown_red_masters > 0
        ? ` red_masters=${report.unknown_red_masters}`
        : '') +
      (report.unknown_cross_reviews !== null && report.unknown_cross_reviews > 0
        ? ` cross_reviews=${report.unknown_cross_reviews}` +
          (report.unknown_cross_review_verdicts !== null && report.unknown_cross_review_verdicts.length > 0
            ? `(${report.unknown_cross_review_verdicts.map(c => `${c.verdict}:${c.jobs}`).join(',')})` : '')
        : '') +
      (report.unknown_review_loads !== null && report.unknown_review_loads > 0
        ? ` review_loads=${report.unknown_review_loads}` +
          (report.unknown_review_load_states !== null && report.unknown_review_load_states.length > 0
            ? `(${report.unknown_review_load_states.map(c => `${c.state}:${c.jobs}`).join(',')}` +
              (report.unknown_review_load_findings_known !== null && report.unknown_review_load_findings_known > 0 &&
               report.unknown_review_load_findings_sum !== null
                ? `,findings:${Math.round((report.unknown_review_load_findings_sum / report.unknown_review_load_findings_known) * 1e6) / 1e6}`
                : '') + ')'
            : '')
        : '') +
      (report.unknown_publish_classes !== null && report.unknown_publish_classes.length > 0
        ? ` publish_classes=${report.unknown_publish_classes.map(c => `${c.publish_class}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_launch_fail_reasons !== null && report.unknown_launch_fail_reasons.length > 0
        ? ` launch_fail_reasons=${report.unknown_launch_fail_reasons.map(c => `${c.reason}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_launch_fail_classes !== null && report.unknown_launch_fail_classes.length > 0
        ? ` launch_fail_classes=${report.unknown_launch_fail_classes.map(c => `${c.class}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_launch_fail_actions !== null && report.unknown_launch_fail_actions.length > 0
        ? ` launch_fail_actions=${report.unknown_launch_fail_actions.map(c => `${c.action}:${c.jobs}`).join(',')}`
        : '') +
      (report.unknown_lane_overrides !== null && report.unknown_lane_overrides > 0
        ? ` lane_overrides=${report.unknown_lane_overrides}` +
          (report.unknown_lane_override_reasons !== null && report.unknown_lane_override_reasons.length > 0
            ? `(${report.unknown_lane_override_reasons.map(c => `${c.reason}:${c.jobs}`).join(',')})` : '')
        : '') +
      (report.unknown_lane_blocked !== null && report.unknown_lane_blocked > 0
        ? ` lane_blocked=${report.unknown_lane_blocked}` +
          (report.unknown_lane_blocked_reasons !== null && report.unknown_lane_blocked_reasons.length > 0
            ? `(${report.unknown_lane_blocked_reasons.map(c => `${c.reason}:${c.jobs}`).join(',')})` : '')
        : ''),
  ];
  const rows = report.proposals.map(p => {
    const reverted = p.reverted_n > 0 ? ` reverted=${p.reverted_n}` : '';
    const evidence = evidenceSuffix(p.evidence);
    return p.status === 'proposed'
      ? `${p.work_class}/${p.lane}: proposed ${p.baseline_weight} -> ${p.proposed_weight} (known=${p.known_n}${reverted})${evidence}`
      : `${p.work_class}/${p.lane}: insufficient evidence known=${p.known_n}${reverted} need=${report.bounds.min_samples}; baseline ${p.baseline_weight} unchanged${evidence}`;
  });
  const none = report.proposals.length === 0 ? ['insufficient evidence: no classified known outcomes'] : [];
  const usage = report.usage_missing !== null && report.usage_sources !== null &&
    (report.usage_missing.length > 0 || report.usage_sources.length > 0)
    ? [`usage coverage:` +
        (report.usage_missing.length > 0 ? ` missing=${report.usage_missing.map(c => `${c.usage_missing}:${c.jobs}`).join(',')}` : '') +
        (report.usage_sources.length > 0 ? ` sources=${report.usage_sources.map(c => `${c.usage_source}:${c.jobs}`).join(',')}` : '')]
    : [];
  const repoMix = report.repos !== null && report.repos.length > 0
    ? [`repo mix: ${report.repos.map(c => `${c.repo}:${c.jobs}`).join(',')}`]
    : [];
  const coverage = [
    ...(report.truncated ? ['coverage: retained tail only; older ledger rows were not read'] : []),
    ...(report.eval_state !== 'healthy'
      ? [`eval coverage: lane-scores.json ${report.eval_state}; no passk evidence joined`]
      : []),
    ...(report.spend_state !== 'read'
      ? [`spend coverage: api-spend.jsonl ${report.spend_state}; no spend-derived costs joined`]
      : report.spend_truncated
        ? ['spend coverage: retained tail only; spend-derived costs withheld because earlier calls may be missing']
        : []),
    ...(report.market_state !== 'read'
      ? [`market coverage: work-market.jsonl ${report.market_state}; work_class groups reflect jobs-ledger fields only`]
      : report.market_truncated
        ? ['market coverage: retained tail only; work_class joins cover the newest bytes']
        : []),
    ...(report.empty_tag_state !== 'read'
      ? [`empty-tag coverage: empty-tags.jsonl ${report.empty_tag_state}; no empty finish causes joined`]
      : report.empty_tag_truncated
        ? ['empty-tag coverage: retained tail only; empty_tag joins cover the newest bytes']
        : []),
    ...(report.merge_events_state !== 'read'
      ? [`merge-event coverage: merge-events.jsonl ${report.merge_events_state}; no merge-queue evidence joined`]
      : report.merge_events_truncated
        ? ['merge-event coverage: retained tail only; merge_queue joins cover the newest bytes']
        : []),
    ...(report.red_master_state !== 'read'
      ? [`red-master coverage: red-master.jsonl ${report.red_master_state}; no red-master incident evidence joined`]
      : report.red_master_truncated
        ? ['red-master coverage: retained tail only; red_master joins cover the newest bytes']
        : []),
    ...(report.revert_ledger_state !== 'read'
      ? [`revert-ledger coverage: revert-outcomes.jsonl ${report.revert_ledger_state}; no scan-detected reverts joined`]
      : []),
    ...(report.authority_state === 'broken'
      ? ['authority coverage: authority ledger chain broken; revert joins cover only the verified prefix']
      : report.authority_state !== 'read'
        ? [`authority coverage: authority ledger ${report.authority_state}; no authority-recorded reverts joined`]
        : []),
    ...(report.reward_state !== 'read'
      ? [`reward coverage: reward-signals.jsonl ${report.reward_state}; no reward-signal evidence joined`]
      : report.reward_truncated
        ? ['reward coverage: retained tail only; reward-signal joins cover the newest bytes']
        : []),
    ...(report.launch_cost_state !== 'read'
      ? [`launch-cost coverage: launch-cost.jsonl ${report.launch_cost_state}; no launch resource evidence joined`]
      : report.launch_cost_truncated
        ? ['launch-cost coverage: retained tail only; launch_cost joins cover the newest bytes']
        : []),
    ...(report.cross_review_state !== 'read'
      ? [`cross-review coverage: cross-review.jsonl ${report.cross_review_state}; no review verdicts joined`]
      : report.cross_review_truncated
        ? ['cross-review coverage: retained tail only; cross_review joins cover the newest bytes']
        : []),
    ...(report.review_signal_state !== 'read'
      ? [`review-signal coverage: review-signals.jsonl ${report.review_signal_state}; no review-load observations joined`]
      : report.review_signal_truncated
        ? ['review-signal coverage: retained tail only; review_load joins cover the newest bytes']
        : []),
    ...(report.job_cost_state !== 'read'
      ? [`job-cost coverage: job-cost-model.jsonl ${report.job_cost_state}; no modeled cost evidence joined`]
      : report.job_cost_truncated
        ? ['job-cost coverage: retained tail only; modeled_cost_usd joins cover the newest bytes']
        : []),
    ...(report.controller_quality_state !== 'read' && report.controller_quality_state !== 'unreported'
      ? [`controller-quality coverage: fleet-controller.json ${report.controller_quality_state}; no lane-quality verdicts joined`]
      : []),
  ];
  const quality = report.controller_quality_state === 'read'
    ? [
        ...(report.controller_quality !== null && report.controller_quality.length === 0
          ? ['controller quality: no lane-quality verdicts recorded']
          : []),
        ...(report.controller_quality !== null && report.controller_quality.length > 0
          ? ['controller quality verdicts (route.quality.v1, newest per lane, advisory context):',
             ...report.controller_quality.map(qualityReceiptLine)]
          : []),
        ...(report.controller_quality_invalid_rows !== null && report.controller_quality_invalid_rows > 0
          ? [`controller quality: ${report.controller_quality_invalid_rows} receipt rows failed validation and were not joined`]
          : []),
      ]
    : [];
  return [header, counts, ...resolution, `ledger ${report.ledger.path}`, ...usage, ...repoMix, ...coverage, ...quality, ...communitySeatLines(report), ...rows, ...none];
}

export async function cmdFleetRouterWeights(
  args: string[],
  read: (opts: { runsDir?: string }) => Promise<RouterOutcomeRead> = readRouterOutcomes,
  now: () => string = () => new Date().toISOString(),
  readController: (opts: { runsDir?: string }) => Promise<ControllerQualityRead> = readControllerQuality,
): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(FLEET_ROUTER_WEIGHTS_USAGE);
    return 0;
  }
  const parsed = parseArgs(args);
  if (!parsed) {
    console.error(FLEET_ROUTER_WEIGHTS_USAGE);
    return 2;
  }
  let result: RouterOutcomeRead;
  const runsOpts = parsed.runsDir === undefined ? {} : { runsDir: parsed.runsDir };
  try {
    result = await read(runsOpts);
  } catch {
    console.error('Router weight proposals unavailable.');
    return 1;
  }
  // The controller and community-seat reads are advisory context: a
  // failure degrades to an 'unreadable' state on the report, never to a
  // command failure.
  const controller = await readController(runsOpts).catch(
    (): ControllerQualityRead => ({ state: 'unreadable', path: '', receipts: [], invalid_rows: null }));
  const communitySeats = await readOutsidePrCommunitySeats(runsOpts).catch(
    (): OutsidePrCommunitySeatsRead => ({
      state: 'unreadable', path: '', truncated: false, ignored_rows: null,
      window_days: COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS, since: '', seats: [],
      areas: { cells: [], unknown: null, empty: null }, coverage: null,
    }));
  const report = buildRouterWeightProposalReport(result, now(), { controllerQuality: controller, communitySeats });
  // The recorded replay verdict is advisory context like the community-seat
  // read: a journal problem degrades to a coverage line, never a command
  // failure. `latest_replay` carries the newest router.weight-replay.v1 row
  // the daemon's weight-replay-sync job journaled (null when none exists);
  // `replay_state` reports the journal read behind it.
  const replay = await readLatestWeightReplay(runsOpts).catch(
    (): WeightReplayJournalRead => ({ state: 'unreadable', path: '', truncated: false, row: null, invalidRows: 0 }));
  if (parsed.json) {
    console.log(JSON.stringify({ ...report, latest_replay: replay.row, replay_state: replay.state }));
  } else {
    console.log([...proposalLines(report), ...replayCoverageLines(replay)].join('\n'));
  }
  return result.state === 'read' ? 0 : 1;
}
