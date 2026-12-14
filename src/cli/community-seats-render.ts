/**
 * Shared text rendering for the community-seat section both weight
 * reports carry — `phm fleet router-weights` (router.weight-proposals.v1)
 * and `phm router tune` (router.tune.report.v1) embed the same
 * `community_seats_*` fields folded from metrics/outside-pr-outcomes.jsonl
 * by src/core/router/community-seats.ts. The honesty rules live here once:
 * unknown denominators print 'unknown', never 0; degraded journal states
 * print a coverage line, never an empty-seat claim; 'unreported' (the
 * caller supplied no read) prints nothing.
 */
import type {
  CommunityAreaOutcome,
  CommunityAreaTally,
  CommunitySeatOutcome,
  CommunitySeatsCoverage,
  CommunitySeatsState,
} from '../core/router/community-seats.js';

/**
 * The community-seat report fields a weight surface embeds — the
 * structural subset of router.weight-proposals.v1 and
 * router.tune.report.v1 the renderer reads.
 */
export interface CommunitySeatsReportFields {
  community_seats_state: CommunitySeatsState | 'unreported';
  community_seats_truncated: boolean;
  community_seats_ignored: number | null;
  community_seats_window_days: number | null;
  community_seats: CommunitySeatOutcome[] | null;
  community_seats_areas: CommunityAreaTally | null;
  community_seats_coverage: CommunitySeatsCoverage | null;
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
export function communitySeatLines(report: CommunitySeatsReportFields): string[] {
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
    lines.push(`  community-seat coverage: newest outside-PR scan ${coverage.scan_at}`);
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
