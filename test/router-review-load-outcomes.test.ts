import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  foldReviewLoadOutcomes,
  REVIEW_LOAD_OUTCOMES_MAX_CELLS,
} from '../src/core/router/review-load-outcomes.js';
import {
  readRouterOutcomes,
  type ReviewLoadEvidence,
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
    market_view: null,
    handoff_trigger: null, handoff_lane: null, handoff_target: null,
    provider_wall_trigger: null, provider_wall_pattern: null, provider_wall_lane: null,
    pool_kind: null, pool_mem_free_pct: null, pool_swap_gb: null,
    launch_mem_free_pct: null, launch_swap_gb: null,
    launch_fail_reason: null, launch_fail_class: null, launch_fail_action: null, launch_fail_attempt: null,
    node_outcome: null, node_id: null, node_pack: null,
    session_pool_outcome: null, session_pool_id: null,
    recovery_parent: null, recovery_reason: null,
    spawned_recovery: null, spawned_recovery_child: null,
    merge_queue: null, cross_review: null, review_load: null,
    launch_cost_status: null, launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null,
    modeled_cost_usd: null,
    task_hash: null, prompt_hash: null, base_sha: null, rebase_hash: null,
    publish_class: null, publish_inferred: null,
    passk: null,
    ...over,
  } as RouterOutcome;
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
    job_cost_state: 'missing', job_cost_truncated: false,
    outcomes: [], malformed_rows: 0, unattached_rows: 0, ambiguous_urls: 0, session_rows: 0, truncated: false,
    ...over,
  } as RouterOutcomeRead;
}

const load = (
  state: 'triggered' | 'refused',
  findings: number | null,
  sampled: number,
  at = '2026-11-21T00:00:00Z',
): ReviewLoadEvidence => ({ state, findings, sampled, at });

describe('foldReviewLoadOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded review-load observation', () => {
    expect(foldReviewLoadOutcomes([])).toEqual([]);
    expect(foldReviewLoadOutcomes([
      outcome('A', { review_load: null }),
      // A recorded observation joins its cell even when the job
      // recorded no other outcome evidence.
      outcome('B', { review_load: load('triggered', 0, 0), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ])).toHaveLength(1);
    expect(foldReviewLoadOutcomes([
      outcome('A', { review_load: null }),
      outcome('B', { review_load: null }),
    ])).toEqual([]);
  });

  it('partitions the recorded observations into the four closed (state, band) cells', () => {
    const cells = foldReviewLoadOutcomes([
      outcome('A', { review_load: load('triggered', 0, 0) }),
      outcome('B', { review_load: load('triggered', 3, 3) }),
      outcome('C', { review_load: load('triggered', null, 0) }),
      outcome('D', { review_load: load('refused', null, 0) }),
      // No recorded observation joins no cell.
      outcome('E', { review_load: null }),
    ]);
    expect(cells.map((c) => [c.state, c.band, c.jobs])).toEqual([
      ['refused', 'not_fetched', 1],
      ['triggered', 'clean', 1],
      ['triggered', 'findings', 1],
      ['triggered', 'unknown', 1],
    ]);
  });

  it('tallies jobs, the outcome block, findings_known and findings_mean per cell', () => {
    const cells = foldReviewLoadOutcomes([
      outcome('A', { review_load: load('triggered', 2, 2), merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false }),
      outcome('B', { review_load: load('triggered', 4, 4), merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { review_load: load('triggered', 0, 0), merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { review_load: load('refused', null, 0), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { review_load: null }),
    ]);
    expect(cells).toHaveLength(3);
    const findings = cells.find((c) => c.band === 'findings')!;
    expect(findings).toMatchObject({
      state: 'triggered', band: 'findings', jobs: 2, resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      findings_known: 2, findings_mean: 3,
    });
    const clean = cells.find((c) => c.band === 'clean')!;
    expect(clean).toMatchObject({
      state: 'triggered', band: 'clean', jobs: 1, resolved: 1, held: 0, reverted: 1, merge_rate: 0,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      findings_known: 1, findings_mean: 0,
    });
    const refused = cells.find((c) => c.band === 'not_fetched')!;
    expect(refused).toMatchObject({
      state: 'refused', band: 'not_fetched', jobs: 1, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      // A refused observation never fetched findings — the count
      // stays unknown, never zero.
      findings_known: 0, findings_mean: null,
    });
    // Largest cell first; ties break state then band.
    expect(cells[0]!.band).toBe('findings');
  });

  it('keeps merge_rate, empty_rate, findings_mean and every mean null when nothing recorded them', () => {
    const cells = foldReviewLoadOutcomes([
      outcome('A', { review_load: load('triggered', null, 0), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { review_load: load('triggered', null, 0), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      state: 'triggered', band: 'unknown', jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      findings_known: 0, findings_mean: null,
    });
  });

  it('orders cells by jobs descending then state then band', () => {
    const cells = foldReviewLoadOutcomes([
      outcome('A', { review_load: load('triggered', null, 0) }),
      outcome('B', { review_load: load('triggered', 0, 0) }),
      outcome('C', { review_load: load('triggered', 0, 0) }),
      outcome('D', { review_load: load('triggered', 0, 0) }),
      outcome('E', { review_load: load('refused', null, 0) }),
      outcome('F', { review_load: load('refused', null, 0) }),
      outcome('G', { review_load: load('triggered', 2, 1) }),
    ]);
    expect(cells.map((c) => [c.state, c.band, c.jobs])).toEqual([
      ['triggered', 'clean', 3], ['refused', 'not_fetched', 2],
      ['triggered', 'findings', 1], ['triggered', 'unknown', 1],
    ]);
  });

  it('caps the cell list at REVIEW_LOAD_OUTCOMES_MAX_CELLS keeping the largest', () => {
    // The vocabulary is closed at four cells; a pathological outcome
    // set can only mint cells the fold admitted, so the cap bounds a
    // future vocabulary growth — an oversized same-cell set stays one
    // cell and the bound holds.
    const outcomes = Array.from({ length: REVIEW_LOAD_OUTCOMES_MAX_CELLS * 10 }, (_, i) =>
      outcome(`J${i}`, { review_load: load(i % 2 === 0 ? 'triggered' : 'refused', i % 2 === 0 ? 0 : null, 0) }));
    const cells = foldReviewLoadOutcomes(outcomes);
    expect(cells.length).toBeLessThanOrEqual(REVIEW_LOAD_OUTCOMES_MAX_CELLS);
    expect(cells.map((c) => c.jobs).reduce((a, b) => a + b, 0)).toBe(REVIEW_LOAD_OUTCOMES_MAX_CELLS * 10);
  });
});

describe('router outcomes review_loads block', () => {
  it('reports cell tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { review_load: load('triggered', 0, 0), merged: true, reverted: false, empty: true }),
        outcome('B', { review_load: load('refused', null, 0), merged: false }),
        outcome('C', { review_load: load('triggered', null, 0), merged: null, empty: null }),
        outcome('D', { review_load: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.review_loads).toHaveLength(3);
    const clean = report.review_loads.find((c) => c.band === 'clean')!;
    expect(clean).toMatchObject({ state: 'triggered', jobs: 1, resolved: 1, held: 1, merge_rate: 1, findings_known: 1, findings_mean: 0 });
    const refused = report.review_loads.find((c) => c.band === 'not_fetched')!;
    expect(refused).toMatchObject({ state: 'refused', jobs: 1, resolved: 1, held: 0, merge_rate: 0, findings_known: 0, findings_mean: null });
    const unknown = report.review_loads.find((c) => c.band === 'unknown')!;
    expect(unknown).toMatchObject({ state: 'triggered', jobs: 1, resolved: 0, held: 0, merge_rate: null, findings_known: 0, findings_mean: null });
  });

  it('renders one text line per cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { review_load: load('triggered', 2, 2), merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { review_load: load('refused', null, 0), merged: false, empty: null }),
        outcome('C', { review_load: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('review_state='));
    // Two jobs; the refused cell sorts first only on a jobs tie —
    // findings (jobs 1) and refused (jobs 1) break state then band:
    // 'refused' < 'triggered', so refused leads.
    expect(blockLines).toEqual([
      'review_state=refused review_band=not_fetched jobs=1 resolved=1 held=0 reverted=0 merge_rate=0 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown findings_mean=unknown',
      'review_state=triggered review_band=findings jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) findings_mean=2 (1 known)',
    ]);
    // Cell lines precede the per-job outcome rows.
    const afterCells = lines.slice(lines.indexOf(blockLines[1]!) + 1);
    expect(afterCells.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line still carries the folded review_load label —
    // a different shape (state,findings:N,sampled:M@at) that does not
    // collide with the block's review_state=/review_band= prefix.
    expect(lines.find((l) => l.startsWith('A '))).toContain('review_load=triggered,findings:2,sampled:2@2026-11-21T00:00:00Z');
  });

  it('stays empty when no retained outcome recorded a review-load observation', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { review_load: null }), outcome('B', { review_load: null })],
    }), 100);
    expect(report.review_loads).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('review_state='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger and review-signal journal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-review-load-'));
    roots.push(root);
    const runs = join(root, 'runs');
    const ashlar = join(root, 'ashlr');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    mkdirSync(join(ashlar, 'devin'), { recursive: true });
    const head = 'a'.repeat(40);
    const signal = (number: number, state: 'triggered' | 'refused', findingsCount: number | null, findingsSampled: number, at: string, reason?: string) => JSON.stringify({
      v: 1, at, repo: 'ashlrai/phantom', number, headSha: head,
      key: `ashlrai/phantom#${number}@${head}`,
      state, ...(reason !== undefined ? { reason } : {}),
      findingsCount, findingsSampled,
      engine: 'devin', model: 'devin-review', family: 'cognition', seatId: 'seat-1',
    });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // R1 claimed PR 42, drew a clean triggered observation, then merged.
      '{"job":"R1","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/42","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"R1","lane":"codex","phase":"MERGED","pr_url":"https://github.com/ashlrai/phantom/pull/42","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // R2 claimed PR 43, drew a findings observation (3 items, 3 sampled), closed unmerged.
      '{"job":"R2","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/43","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"R2","lane":"codex","phase":"CLOSED","pr_url":"https://github.com/ashlrai/phantom/pull/43","ts":"2026-11-01T01:10:00Z"}',
      // R3 claimed PR 44, drew a triggered observation whose findings
      // fetch failed (count null, sample 0) — the unknown cohort.
      '{"job":"R3","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/44","ts":"2026-11-01T00:20:00Z"}',
      // R4 claimed PR 45 but no signal row names it — joins no cell.
      '{"job":"R4","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/45","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"R4","lane":"codex","phase":"MERGED","pr_url":"https://github.com/ashlrai/phantom/pull/45","ts":"2026-11-01T01:30:00Z"}',
      // R5 claimed PR 47, drew a refused observation, merged and was
      // later recorded reverted.
      '{"job":"R5","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/47","ts":"2026-11-01T00:40:00Z"}',
      '{"job":"R5","lane":"codex","phase":"MERGED","pr_url":"https://github.com/ashlrai/phantom/pull/47","ts":"2026-11-01T01:40:00Z","mergedAt":"2026-11-01T02:40:00Z","reverted":true}',
      // PR 46 has a signal but no jobs outcome claims it: joins nothing.
    ].join('\n'));
    writeFileSync(join(ashlar, 'devin', 'review-signals.jsonl'), [
      signal(42, 'triggered', 0, 0, '2026-11-01T00:30:00Z'),
      signal(43, 'triggered', 3, 3, '2026-11-01T00:40:00Z'),
      signal(44, 'triggered', null, 0, '2026-11-01T00:45:00Z'),
      // A refused row carries no findings fetch at all.
      signal(47, 'refused', null, 0, '2026-11-01T00:50:00Z', 'head-moved'),
      // PR 46's signal-only row creates no outcome.
      signal(46, 'triggered', 1, 1, '2026-11-01T00:55:00Z'),
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: ashlar, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.review_signal_state).toBe('read');
    expect(report.review_loads).toHaveLength(4);
    const byCell = new Map(report.review_loads.map((c) => [`${c.state}/${c.band}`, c]));
    expect(byCell.get('triggered/clean')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.25, wall_known: 1, wall_s_mean: 900,
      findings_known: 1, findings_mean: 0,
    });
    expect(byCell.get('triggered/findings')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      findings_known: 1, findings_mean: 3,
    });
    expect(byCell.get('triggered/unknown')).toMatchObject({
      jobs: 1, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      findings_known: 0, findings_mean: null,
    });
    expect(byCell.get('refused/not_fetched')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 1, merge_rate: 0,
      findings_known: 0, findings_mean: null,
    });
    // R4 (no signal row) joins no cell; PR 46's signal-only row creates none.
    expect(report.review_loads.reduce((n, c) => n + c.jobs, 0)).toBe(4);
    // The per-job line still carries the joined observation.
    const lines = routerOutcomeLines(report);
    expect(lines.find((l) => l.startsWith('R1 '))).toContain('review_load=triggered,findings:0,sampled:0@2026-11-01T00:30:00Z');
    expect(lines.find((l) => l.startsWith('R5 '))).toContain('review_load=refused,findings:unknown,sampled:0@2026-11-01T00:50:00Z');
  });
});
