import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  USAGE_PROVENANCE_OUTCOMES_MAX_CELLS,
  foldUsageProvenanceOutcomes,
} from '../src/core/router/usage-provenance-outcomes.js';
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
    market_rejected: null, market_view: null,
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

describe('foldUsageProvenanceOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded provenance label', () => {
    expect(foldUsageProvenanceOutcomes([])).toEqual([]);
    expect(foldUsageProvenanceOutcomes([
      outcome('A'),
      // A finish with neither label recorded joins no cell — the
      // no-provenance-recorded cohort is untallied, never guessed.
      outcome('B', { usage_source: null, usage_missing: null, tokens_total: 500 }),
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded (kind, label) cell', () => {
    const cells = foldUsageProvenanceOutcomes([
      outcome('A', { usage_source: 'devin-sessions-db', tokens_total: 900, merged: true }),
      outcome('B', { usage_source: 'devin-sessions-db', tokens_total: 1100, merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { usage_source: 'devin-sessions-db', tokens_total: null, merged: true, reverted: true }),
      // The consulted-but-incomplete pair: a recorded source path
      // plus a recorded capture-gap reason joins both cells, each
      // counting the other as paired.
      outcome('D', { usage_source: 'claude-result-json', usage_missing: 'claude-usage-incomplete', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null, tokens_total: null }),
      outcome('E', { usage_missing: 'tokens-line-not-in-log', merged: true, empty: false }),
      // Wholly unmeasured usage records only the gap reason.
      outcome('F', { usage_missing: 'devin-session-db-missing', merged: false }),
      // No provenance at all joins no cell.
      outcome('G'),
    ]);
    expect(cells).toHaveLength(5);
    const devin = cells.find((c) => c.kind === 'source' && c.label === 'devin-sessions-db')!;
    expect(devin).toMatchObject({
      kind: 'source', label: 'devin-sessions-db', jobs: 3, paired: 0, tokens_known: 2,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 3, ci_first_pass_rate: 0.666667,
      cost_known: 3, cost_usd_mean: 2,
      wall_known: 3, wall_s_mean: 700,
      empty_known: 1, empty: 1, empty_rate: 1,
    });
    const claude = cells.find((c) => c.kind === 'source' && c.label === 'claude-result-json')!;
    expect(claude).toMatchObject({
      kind: 'source', label: 'claude-result-json', jobs: 1, paired: 1, tokens_known: 0,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const gap = cells.find((c) => c.kind === 'missing' && c.label === 'claude-usage-incomplete')!;
    expect(gap).toMatchObject({ kind: 'missing', jobs: 1, paired: 1, tokens_known: 0 });
    const tokensGap = cells.find((c) => c.kind === 'missing' && c.label === 'tokens-line-not-in-log')!;
    expect(tokensGap).toMatchObject({ kind: 'missing', jobs: 1, paired: 0, held: 1, merge_rate: 1 });
    const dbGap = cells.find((c) => c.kind === 'missing' && c.label === 'devin-session-db-missing')!;
    expect(dbGap).toMatchObject({ kind: 'missing', jobs: 1, paired: 0, held: 0, merge_rate: 0 });
  });

  it('keeps every recorded label as its own cell — the vocabulary admits producer drift', () => {
    const cells = foldUsageProvenanceOutcomes([
      outcome('A', { usage_source: 'future-path', merged: false }),
      outcome('B', { usage_missing: 'future-gap-reason' }),
      outcome('C'),
    ]);
    expect(cells.map((c) => `${c.kind}:${c.label}`).sort()).toEqual([
      'missing:future-gap-reason', 'source:future-path',
    ]);
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldUsageProvenanceOutcomes([
      outcome('A', { usage_source: 'tokens-line', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { usage_source: 'tokens-line', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      kind: 'source', label: 'tokens-line', jobs: 2, paired: 0, tokens_known: 0,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('counts a merge recorded as reverted in resolved, never in held', () => {
    const cells = foldUsageProvenanceOutcomes([
      outcome('A', { usage_source: 'tokens-line', merged: true, reverted: true }),
      outcome('B', { usage_source: 'tokens-line', merged: true }),
      outcome('C', { usage_source: 'tokens-line', merged: false }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 3, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
    });
  });

  it('orders cells by jobs descending, then kind (missing before source), then label', () => {
    const cells = foldUsageProvenanceOutcomes([
      outcome('A', { usage_source: 'tokens-line' }),
      outcome('B', { usage_missing: 'devin-usage-incomplete' }),
      outcome('C', { usage_missing: 'devin-usage-incomplete' }),
      outcome('D', { usage_source: 'claude-result-json' }),
      outcome('E', { usage_source: 'claude-result-json' }),
      outcome('F', { usage_source: 'devin-sessions-db' }),
    ]);
    // The two-jobs missing cell leads; the tied two-jobs source cell
    // follows (missing kind sorts before source); the one-job source
    // cells trail sorted by label.
    expect(cells.map((c) => `${c.kind}:${c.label}`)).toEqual([
      'missing:devin-usage-incomplete',
      'source:claude-result-json',
      'source:devin-sessions-db',
      'source:tokens-line',
    ]);
  });

  it('caps the cell list at USAGE_PROVENANCE_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: USAGE_PROVENANCE_OUTCOMES_MAX_CELLS + 4 }, (_, i) =>
      outcome(`J${i}`, { usage_missing: `gap-${i}` }));
    outcomes.push(outcome('JX', { usage_source: 'tokens-line' }));
    outcomes.push(outcome('JY', { usage_source: 'tokens-line' }));
    const cells = foldUsageProvenanceOutcomes(outcomes);
    expect(cells).toHaveLength(USAGE_PROVENANCE_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ kind: 'source', label: 'tokens-line', jobs: 2 });
  });
});

describe('router outcomes usage_provenance block', () => {
  it('reports usage_provenance folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { usage_source: 'devin-sessions-db', tokens_total: 800, merged: true }),
        outcome('B', { usage_missing: 'tokens-line-not-in-log', merged: false }),
        outcome('C'),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.usage_provenance).toHaveLength(2);
    const devin = report.usage_provenance.find((c) => c.kind === 'source')!;
    expect(devin).toMatchObject({ label: 'devin-sessions-db', jobs: 1, held: 1, merge_rate: 1, tokens_known: 1 });
    const gap = report.usage_provenance.find((c) => c.kind === 'missing')!;
    expect(gap).toMatchObject({ label: 'tokens-line-not-in-log', jobs: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line pair per cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { usage_source: 'devin-sessions-db', usage_missing: 'devin-usage-incomplete', tokens_total: 700, merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: true }),
        outcome('B', { usage_missing: 'tokens-line-not-in-log', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
        outcome('C'),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('usage_kind='));
    // The per-job outcome rows also print usage_source=/usage_missing=
    // but never usage_kind= — every usage_kind= line is a block cell.
    expect(blockLines).toEqual([
      // A's recorded token total counts toward tokens_known even
      // inside the missing cell — the count reports what the ledger
      // holds, never the producer contract's assumption.
      'usage_kind=missing usage_label=devin-usage-incomplete jobs=1 paired=1 tokens_known=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=1 (1 known)',
      'usage_kind=missing usage_label=tokens-line-not-in-log jobs=1 paired=0 tokens_known=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=unknown cost_usd_mean=unknown wall_s_mean=unknown empty=unknown',
      'usage_kind=source usage_label=devin-sessions-db jobs=1 paired=1 tokens_known=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=1 (1 known)',
    ]);
    const afterBlock = lines.slice(lines.indexOf(blockLines[2]!) + 1);
    expect(afterBlock.some((l) => l.includes('merged='))).toBe(true);
  });

  it('stays empty when no retained outcome carried a usage provenance label', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A'), outcome('B', { tokens_total: 400 })],
    }), 100);
    expect(report.usage_provenance).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('usage_kind='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-usage-provenance-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // P1's finish recorded the sessions-DB path with a token total,
      // then merged.
      '{"job":"P1","event":"claim","lane":"devin","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"P1","event":"finish","lane":"devin","tokens_total":4200,"usage_source":"devin-sessions-db","ts":"2026-11-01T01:00:00Z"}',
      '{"job":"P1","lane":"devin","phase":"MERGED","ts":"2026-11-01T02:00:00Z","mergedAt":"2026-11-01T03:00:00Z","cost_usd":1.5,"wall_s":1200,"ci_first_pass":true}',
      // P2's finish recorded the consulted-but-incomplete pair — the
      // result row answered but tokens stayed unknowable — then the
      // job closed unmerged.
      '{"job":"P2","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"P2","event":"finish","lane":"claude","usage_source":"claude-result-json","usage_missing":"claude-usage-incomplete","ts":"2026-11-01T01:10:00Z"}',
      '{"job":"P2","lane":"claude","phase":"CLOSED","ts":"2026-11-01T03:10:00Z"}',
      // P3's usage stayed wholly unmeasured — only the gap reason
      // recorded — and the finish still produced a diff.
      '{"job":"P3","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"P3","event":"finish","lane":"codex","usage_missing":"tokens-line-not-in-log","empty":false,"ts":"2026-11-01T01:20:00Z"}',
      '{"job":"P3","lane":"codex","phase":"MERGED","ts":"2026-11-01T02:20:00Z","mergedAt":"2026-11-01T03:20:00Z","reverted":true}',
      // P4 recorded no provenance at all — joins no cell.
      '{"job":"P4","event":"claim","lane":"alpha","repo":"phantom","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"P4","event":"finish","lane":"alpha","ts":"2026-11-01T01:30:00Z"}',
      // P5's out-of-shape labels are skipped by the outcome fold —
      // never tallied.
      '{"job":"P5","event":"claim","lane":"alpha","repo":"phantom","ts":"2026-11-01T00:40:00Z"}',
      '{"job":"P5","event":"finish","lane":"alpha","usage_source":"Two Words","usage_missing":"Not A Label!","ts":"2026-11-01T01:40:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.usage_provenance).toHaveLength(4);
    const byCell = new Map(report.usage_provenance.map((c) => [`${c.kind}:${c.label}`, c]));
    expect(byCell.get('source:devin-sessions-db')).toMatchObject({
      jobs: 1, paired: 0, tokens_known: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 1200,
    });
    expect(byCell.get('source:claude-result-json')).toMatchObject({
      jobs: 1, paired: 1, tokens_known: 0, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
    });
    expect(byCell.get('missing:claude-usage-incomplete')).toMatchObject({
      jobs: 1, paired: 1, tokens_known: 0, resolved: 1, held: 0, merge_rate: 0,
    });
    expect(byCell.get('missing:tokens-line-not-in-log')).toMatchObject({
      jobs: 1, paired: 0, tokens_known: 0, resolved: 1, held: 0, reverted: 1, merge_rate: 0,
      empty_known: 1, empty: 0, empty_rate: 0,
    });
    // P4's no-provenance finish and P5's out-of-shape labels join no
    // cell — 'Two Words'/'Not A Label!' never tally.
    expect(byCell.has('source:Two Words')).toBe(false);
    expect(byCell.has('missing:Not A Label!')).toBe(false);
    // Four cell memberships across three jobs: P2's
    // consulted-but-incomplete pair joins two cells.
    expect(report.usage_provenance.reduce((n, c) => n + c.jobs, 0)).toBe(4);
  });
});
