import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  REVIEW_LOAD_OUTCOMES_MAX_CELLS,
  foldReviewLoadOutcomes,
} from '../src/core/router/review-load-outcomes.js';
import {
  readRouterOutcomes,
  type RouterOutcome,
  type RouterOutcomeRead,
} from '../src/core/router/outcomes.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function outcome(job_id: string, over: Partial<RouterOutcome> = {}): RouterOutcome {
  return {
    schema: 'router.outcome.v1', job_id, lane: 'alpha', model: 'm1', tier: 'work', work_class: null, repo: null, area: null, batch: null, batch_size: null,
    lane_hint: null, lane_override: null,
    sublane: null, ab: null, arm: null,
    merged: true, reverted: null, ci_first_pass: true, cost_usd: 1.5, pool_pct_used: null, wall_s: 600,
    tokens_total: null, acus: null, tokens_in: null, tokens_out: null,
    tokens_cache_read: null, tokens_cache_write: null,
    usage_source: null, usage_missing: null,
    ttm_s: null, queue_wait_s: null, ci_wall_s: null, publish_wait_s: null, empty: null, diff_files: null, diff_lines: null,
    exit_code: null, failure_class: null, empty_class: null, empty_tag: null,
    task_outcome: null, lane_hint_blocked_by: null,
    skipped: null, skip_reason: null, skip_code: null,
    deferred: null, defer_reason: null, defer_repeat_of: null,
    noop: null, noop_reason: null, noop_repeat_of: null,
    market_lane: null, market_preferred: null, market_override: null, market_reasons: null,
    market_rejected: null,
    handoff_trigger: null, handoff_lane: null, handoff_target: null,
    provider_wall_trigger: null, provider_wall_pattern: null, provider_wall_lane: null,
    pool_kind: null, pool_mem_free_pct: null, pool_swap_gb: null,
    launch_mem_free_pct: null, launch_swap_gb: null,
    launch_fail_reason: null, launch_fail_class: null, launch_fail_action: null, launch_fail_attempt: null,
    node_outcome: null, node_id: null, node_pack: null,
    recovery_parent: null, recovery_reason: null,
    spawned_recovery: null, spawned_recovery_child: null,
    merge_queue: null, cross_review: null, review_load: null,
    launch_cost_status: null, launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null,
    task_hash: null, prompt_hash: null, base_sha: null, rebase_hash: null,
    publish_class: null, publish_inferred: null,
    passk: null,
    ...over,
  };
}

function read(over: Partial<RouterOutcomeRead> = {}): RouterOutcomeRead {
  return {
    state: 'read', path: '/runs/metrics/jobs.jsonl', eval_state: 'missing',
    spend_state: 'missing', spend_truncated: false,
    market_state: 'missing', market_truncated: false,
    empty_tag_state: 'missing', empty_tag_truncated: false,
    merge_events_state: 'missing', merge_events_truncated: false,
    revert_ledger_state: 'missing',
    authority_state: 'missing',
    reward_state: 'missing', reward_truncated: false,
    launch_cost_state: 'missing', launch_cost_truncated: false,
    cross_review_state: 'missing', cross_review_truncated: false,
    review_signal_state: 'missing', review_signal_truncated: false,
    outcomes: [], malformed_rows: 0, unattached_rows: 0, ambiguous_urls: 0, session_rows: 0, truncated: false,
    ...over,
  };
}

const triggered = (findings: number | null = 4, sampled = 4): NonNullable<RouterOutcome['review_load']> =>
  ({ state: 'triggered', findings, sampled, at: '2026-11-21T00:00:00Z' });
const refused = (): NonNullable<RouterOutcome['review_load']> =>
  ({ state: 'refused', findings: null, sampled: 0, at: '2026-11-22T00:00:00Z' });

describe('foldReviewLoadOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded review-load observation', () => {
    expect(foldReviewLoadOutcomes([])).toEqual([]);
    expect(foldReviewLoadOutcomes([
      outcome('A', { review_load: null }),
      outcome('B', { review_load: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded gate state', () => {
    const cells = foldReviewLoadOutcomes([
      outcome('A', { review_load: triggered(4), merged: true }),
      outcome('B', { review_load: triggered(2, 2), merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { review_load: triggered(5, 5), merged: true, reverted: true }),
      outcome('D', { review_load: refused(), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { review_load: refused() }),
      // No recorded observation joins no cell.
      outcome('F', { review_load: null }),
    ]);
    expect(cells).toHaveLength(2);
    const trig = cells.find((c) => c.state === 'triggered')!;
    expect(trig).toMatchObject({
      state: 'triggered', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 3, ci_first_pass_rate: 0.666667,
      cost_known: 3, cost_usd_mean: 2,
      wall_known: 3, wall_s_mean: 700,
      empty_known: 1, empty: 1, empty_rate: 1,
      findings_known: 3, findings_mean: 3.666667,
    });
    const ref = cells.find((c) => c.state === 'refused')!;
    expect(ref).toMatchObject({
      state: 'refused', jobs: 2,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
      // A refused observation never carries findings by contract.
      findings_known: 0, findings_mean: null,
    });
    // Largest cell first.
    expect(cells[0]!.state).toBe('triggered');
    expect(cells.length).toBeLessThanOrEqual(REVIEW_LOAD_OUTCOMES_MAX_CELLS);
  });

  it('keeps a null findings count out of findings_known without dropping the observation', () => {
    const cells = foldReviewLoadOutcomes([
      outcome('A', { review_load: triggered(4), merged: true }),
      // A triggered row whose findings fetch failed records state but
      // null findings — it still joins the state cell.
      outcome('B', { review_load: triggered(null, 0), merged: false }),
      outcome('C', { review_load: triggered(2, 2), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      state: 'triggered', jobs: 3,
      resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
      findings_known: 2, findings_mean: 3,
    });
  });

  it('keeps merge_rate, empty_rate, every mean and findings_mean null when nothing recorded them', () => {
    const cells = foldReviewLoadOutcomes([
      outcome('A', { review_load: triggered(3), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { review_load: refused(), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(2);
    const trig = cells.find((c) => c.state === 'triggered')!;
    expect(trig).toMatchObject({
      jobs: 1, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      findings_known: 1, findings_mean: 3,
    });
    const ref = cells.find((c) => c.state === 'refused')!;
    expect(ref).toMatchObject({
      jobs: 1, resolved: 0, merge_rate: null,
      findings_known: 0, findings_mean: null,
    });
  });

  it('orders cells by jobs descending then state ascending deterministically', () => {
    const cells = foldReviewLoadOutcomes([
      outcome('A', { review_load: refused() }),
      outcome('B', { review_load: triggered(1), merged: false }),
      outcome('C', { review_load: triggered(2), merged: false }),
      outcome('D', { review_load: triggered(3), merged: true }),
      outcome('E', { review_load: refused() }),
    ]);
    // Jobs descending first; on the 1-vs-1 tie the state word sorts
    // ascending, so 'refused' precedes 'triggered'.
    const tied = foldReviewLoadOutcomes([
      outcome('F', { review_load: refused() }),
      outcome('G', { review_load: triggered(1) }),
    ]);
    expect(tied.map((c) => c.state)).toEqual(['refused', 'triggered']);
    expect(cells.map((c) => c.state)).toEqual(['triggered', 'refused']);
    expect(cells[0]).toMatchObject({ jobs: 3, findings_mean: 2 });
    expect(cells[1]).toMatchObject({ jobs: 2 });
  });
});

describe('router outcomes review_loads block', () => {
  it('reports review loads folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { review_load: triggered(4), merged: true }),
        outcome('B', { review_load: refused(), merged: false }),
        outcome('C', { review_load: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.review_loads).toHaveLength(2);
    const trig = report.review_loads.find((c) => c.state === 'triggered')!;
    expect(trig).toMatchObject({ jobs: 1, held: 1, merge_rate: 1, findings_known: 1, findings_mean: 4 });
    const ref = report.review_loads.find((c) => c.state === 'refused')!;
    expect(ref).toMatchObject({ jobs: 1, held: 0, merge_rate: 0, findings_known: 0, findings_mean: null });
  });

  it('renders one text line per state before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { review_load: triggered(4), merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { review_load: refused(), merged: null, empty: null }),
        outcome('C', { review_load: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const loadLines = lines.filter((l) => l.startsWith('review_load_state='));
    expect(loadLines).toEqual([
      'review_load_state=refused jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown findings=unknown',
      'review_load_state=triggered jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) findings=4 (1 known)',
    ]);
    // Review-load lines precede the per-job outcome rows.
    expect(lines[lines.indexOf(loadLines[1]!) + 1]).toContain('merged=');
    // The per-job line carries the folded review_load label.
    expect(lines.find((l) => l.startsWith('A '))).toContain('review_load=triggered,findings:4,sampled:4@2026-11-21T00:00:00Z');
    expect(lines.find((l) => l.startsWith('C '))).toContain('review_load=unknown');
  });

  it('stays empty when no retained outcome carried a recorded review-load observation', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { review_load: null }), outcome('B', { review_load: null })],
    }), 100);
    expect(report.review_loads).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('review_load_state='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger plus the review-signal journal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-review-loads-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      '{"job":"J1","lane":"alpha","phase":"MERGED","pr_url":"https://github.com/ashlrai/phantom/pull/42","ts":"2026-11-23T00:00:00Z","mergedAt":"2026-11-23T01:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      '{"job":"J2","lane":"alpha","phase":"CLOSED","pr_url":"https://github.com/ashlrai/phantom/pull/43","ts":"2026-11-23T00:00:00Z","closedAt":"2026-11-23T01:00:00Z"}',
      // J3's PR recorded no observation -> review_load stays null, joins no cell.
      '{"job":"J3","lane":"beta","phase":"MERGED","pr_url":"https://github.com/ashlrai/phantom/pull/44","ts":"2026-11-23T00:00:00Z","mergedAt":"2026-11-23T01:00:00Z"}',
    ].join('\n'));
    const ashlar = mkdtempSync(join(tmpdir(), 'router-review-loads-ashlr-'));
    roots.push(ashlar);
    mkdirSync(join(ashlar, 'devin'), { recursive: true });
    const signal = (pr: number, extra: Record<string, unknown> = {}): object => {
      const row: Record<string, unknown> = {
        v: 1, at: '2026-11-21T00:00:00.000Z',
        repo: 'ashlrai/phantom', number: pr, headSha: 'a'.repeat(40),
        state: 'triggered', findingsCount: 3, findingsSampled: 3,
        ...extra,
      };
      row['key'] = `${String(row['repo']).toLowerCase()}#${String(row['number'])}@${String(row['headSha']).toLowerCase()}`;
      return row;
    };
    writeFileSync(join(ashlar, 'devin', 'review-signals.jsonl'), [
      JSON.stringify(signal(42, { findingsCount: 4, findingsSampled: 4 })),
      JSON.stringify(signal(43, { state: 'refused', reason: 'quota-exhausted', findingsCount: null, findingsSampled: 0 })),
      // PR 99 has an observation but no jobs outcome claims it: joins nothing.
      JSON.stringify(signal(99)),
    ].join('\n') + '\n');
    const result = await readRouterOutcomes({ runsDir: root, ashlarDir: ashlar, authorityEvidence: null });
    expect(result).toMatchObject({ review_signal_state: 'read' });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.review_loads).toHaveLength(2);
    const byState = new Map(report.review_loads.map((c) => [c.state, c]));
    // J1's head drew a triggered gate and still merged — the observed cohort's yield.
    expect(byState.get('triggered')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.25, wall_known: 1, wall_s_mean: 900,
      findings_known: 1, findings_mean: 4,
    });
    expect(byState.get('refused')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, merge_rate: 0,
      findings_known: 0, findings_mean: null,
    });
  });
});
