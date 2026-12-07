import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  HANDOFF_OUTCOMES_MAX_CELLS,
  foldHandoffOutcomes,
} from '../src/core/router/handoff-outcomes.js';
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

describe('foldHandoffOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded advisory', () => {
    expect(foldHandoffOutcomes([])).toEqual([]);
    expect(foldHandoffOutcomes([
      outcome('A', { handoff_trigger: null }),
      outcome('B', { handoff_trigger: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded (trigger, lane, target) triple', () => {
    const cells = foldHandoffOutcomes([
      outcome('A', { handoff_trigger: 'rate-limit', handoff_lane: 'claude', handoff_target: null, merged: true }),
      outcome('B', { handoff_trigger: 'rate-limit', handoff_lane: 'claude', handoff_target: null, merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { handoff_trigger: 'rate-limit', handoff_lane: 'claude', handoff_target: null, merged: true, reverted: true }),
      outcome('D', { handoff_trigger: 'quota-exhausted', handoff_lane: 'devin', handoff_target: 'fast', lane: 'fast', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { handoff_trigger: 'quota-exhausted', handoff_lane: 'devin', handoff_target: 'fast', lane: 'alpha', merged: true }),
      // No recorded advisory joins no cell.
      outcome('F', { handoff_trigger: null }),
    ]);
    expect(cells).toHaveLength(2);
    const wall = cells.find((c) => c.trigger === 'rate-limit')!;
    expect(wall).toMatchObject({
      trigger: 'rate-limit', lane: 'claude', target: null, jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 3, ci_first_pass_rate: 0.666667,
      cost_known: 3, cost_usd_mean: 2,
      wall_known: 3, wall_s_mean: 700,
      empty_known: 1, empty: 1, empty_rate: 1,
      landed: 0, diverged: 0,
    });
    const quota = cells.find((c) => c.trigger === 'quota-exhausted')!;
    expect(quota).toMatchObject({
      trigger: 'quota-exhausted', lane: 'devin', target: 'fast', jobs: 2,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
      landed: 1, diverged: 1,
    });
    // Largest cell first.
    expect(cells[0]!.trigger).toBe('rate-limit');
  });

  it('splits the same lane and target pair across triggers into honest cells', () => {
    const cells = foldHandoffOutcomes([
      outcome('A', { handoff_trigger: 'rate-limit', handoff_lane: 'claude', handoff_target: null }),
      outcome('B', { handoff_trigger: 'quota-exhausted', handoff_lane: 'claude', handoff_target: 'fast' }),
      outcome('C', { handoff_trigger: 'quota-exhausted', handoff_lane: 'claude', handoff_target: 'work' }),
    ]);
    expect(cells.map((c) => `${c.trigger}/${c.lane ?? 'null'}/${c.target ?? 'null'}`)).toEqual([
      'quota-exhausted/claude/fast',
      'quota-exhausted/claude/work',
      'rate-limit/claude/null',
    ]);
  });

  it('keeps null lane and target halves as recorded evidence, distinct from missing advisories', () => {
    const cells = foldHandoffOutcomes([
      // An advisory whose lane/target sat outside the bounded shape
      // still tallies under the recorded trigger with null halves.
      outcome('A', { handoff_trigger: 'quota-exhausted', handoff_lane: null, handoff_target: null }),
      outcome('B', { handoff_trigger: 'quota-exhausted', handoff_lane: null, handoff_target: null, merged: false }),
      outcome('C', { handoff_trigger: 'rate-limit', handoff_lane: null, handoff_target: 'fast' }),
      outcome('D', { handoff_trigger: null }),
    ]);
    expect(cells).toHaveLength(2);
    const unlabeled = cells.find((c) => c.trigger === 'quota-exhausted')!;
    expect(unlabeled).toMatchObject({
      lane: null, target: null, jobs: 2, resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
      landed: 0, diverged: 0,
    });
    const odd = cells.find((c) => c.trigger === 'rate-limit')!;
    // A target on a rate-limit cell is recorded verbatim — the fold
    // never second-guesses the producer's row — and fidelity still
    // applies against it: C's standing lane 'alpha' is not the
    // recorded target 'fast', so it diverges.
    expect(odd).toMatchObject({ lane: null, target: 'fast', jobs: 1, landed: 0, diverged: 1 });
  });

  it('counts landed and diverged only against a recorded target with a recorded standing lane', () => {
    const cells = foldHandoffOutcomes([
      // target 'fast': A landed on it, B diverged to alpha, C's lane
      // stayed unrecorded and counts in neither.
      outcome('A', { lane: 'fast', handoff_trigger: 'quota-exhausted', handoff_lane: 'devin', handoff_target: 'fast' }),
      outcome('B', { lane: 'alpha', handoff_trigger: 'quota-exhausted', handoff_lane: 'devin', handoff_target: 'fast' }),
      outcome('C', { lane: null, handoff_trigger: 'quota-exhausted', handoff_lane: 'devin', handoff_target: 'fast' }),
      // A rate-limit cell records no target: fidelity stays 0 even
      // when the standing lane could be compared.
      outcome('D', { lane: 'claude', handoff_trigger: 'rate-limit', handoff_lane: 'claude', handoff_target: null }),
    ]);
    const quota = cells.find((c) => c.trigger === 'quota-exhausted')!;
    expect(quota).toMatchObject({ jobs: 3, landed: 1, diverged: 1 });
    const wall = cells.find((c) => c.trigger === 'rate-limit')!;
    expect(wall).toMatchObject({ jobs: 1, landed: 0, diverged: 0 });
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldHandoffOutcomes([
      outcome('A', { handoff_trigger: 'rate-limit', handoff_lane: 'claude', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { handoff_trigger: 'rate-limit', handoff_lane: 'claude', merged: true }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      trigger: 'rate-limit', lane: 'claude', target: null, jobs: 2,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('keeps every rate and mean null when the whole cell recorded nothing measurable', () => {
    const cells = foldHandoffOutcomes([
      outcome('A', { handoff_trigger: 'quota-exhausted', handoff_lane: 'devin', handoff_target: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { handoff_trigger: 'quota-exhausted', handoff_lane: 'devin', handoff_target: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      landed: 0, diverged: 0,
    });
  });

  it('orders cells by jobs then trigger then lane then target deterministically', () => {
    const cells = foldHandoffOutcomes([
      outcome('A', { handoff_trigger: 'quota-exhausted', handoff_lane: 'devin', handoff_target: 'fast' }),
      outcome('B', { handoff_trigger: 'rate-limit', handoff_lane: 'claude' }),
      outcome('C', { handoff_trigger: 'rate-limit', handoff_lane: 'claude' }),
      outcome('D', { handoff_trigger: 'rate-limit', handoff_lane: null }),
      outcome('E', { handoff_trigger: 'quota-exhausted', handoff_lane: 'devin', handoff_target: 'work' }),
    ]);
    expect(cells.map((c) => `${c.trigger}/${c.lane ?? 'null'}/${c.target ?? 'null'}`)).toEqual([
      'rate-limit/claude/null',
      'quota-exhausted/devin/fast',
      'quota-exhausted/devin/work',
      'rate-limit/null/null',
    ]);
  });

  it('caps the cell list at HANDOFF_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: HANDOFF_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { handoff_trigger: 'rate-limit', handoff_lane: `lane-${i}` }));
    outcomes.push(outcome('JX', { handoff_trigger: 'rate-limit', handoff_lane: 'lane-big' }));
    outcomes.push(outcome('JY', { handoff_trigger: 'rate-limit', handoff_lane: 'lane-big' }));
    const cells = foldHandoffOutcomes(outcomes);
    expect(cells).toHaveLength(HANDOFF_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ lane: 'lane-big', jobs: 2 });
  });
});

describe('router outcomes handoffs block', () => {
  it('reports handoffs folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { handoff_trigger: 'rate-limit', handoff_lane: 'claude', merged: true }),
        outcome('B', { handoff_trigger: 'quota-exhausted', handoff_lane: 'devin', handoff_target: 'fast', lane: 'fast', merged: false }),
        outcome('C', { handoff_trigger: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.handoffs).toHaveLength(2);
    const wall = report.handoffs.find((c) => c.trigger === 'rate-limit')!;
    expect(wall).toMatchObject({ lane: 'claude', target: null, jobs: 1, held: 1, merge_rate: 1 });
    const quota = report.handoffs.find((c) => c.trigger === 'quota-exhausted')!;
    expect(quota).toMatchObject({ lane: 'devin', target: 'fast', jobs: 1, held: 0, merge_rate: 0, landed: 1, diverged: 0 });
  });

  it('renders one text line per advisory before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { handoff_trigger: 'rate-limit', handoff_lane: 'claude', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { handoff_trigger: 'quota-exhausted', handoff_lane: 'devin', handoff_target: 'fast', lane: 'fast', merged: null, empty: null }),
        outcome('C', { handoff_trigger: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const handoffLines = lines.filter((l) => l.startsWith('handoff_trigger='));
    expect(handoffLines).toEqual([
      'handoff_trigger=quota-exhausted handoff_lane=devin handoff_target=fast jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown landed=1 diverged=0',
      'handoff_trigger=rate-limit handoff_lane=claude handoff_target=unknown jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) landed=0 diverged=0',
    ]);
    // Handoff lines precede the per-job outcome rows; sibling blocks may
    // render between them and the rows.
    const afterHandoffs = lines.slice(lines.indexOf(handoffLines[1]!) + 1);
    expect(afterHandoffs.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded advisory labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('handoff_trigger=rate-limit handoff_lane=claude handoff_target=unknown');
    expect(lines.find((l) => l.startsWith('C '))).toContain('handoff_trigger=unknown handoff_lane=unknown handoff_target=unknown');
  });

  it('stays empty when no retained outcome carried a recorded advisory', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { handoff_trigger: null }), outcome('B', { handoff_trigger: null })],
    }), 100);
    expect(report.handoffs).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('handoff_trigger='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-handoffs-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // rate-limit: the usage-limit wall scan's once-per-attempt receipt.
      '{"schema":"session-failover.v1","event":"session_handoff_advisory","job":"J1","lane":"claude","trigger":"rate-limit","target":null,"ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J1","lane":"claude","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      '{"schema":"session-failover.v1","event":"session_handoff_advisory","job":"J2","lane":"claude","trigger":"rate-limit","target":null,"ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J2","lane":"claude","phase":"CLOSED","ts":"2026-11-01T01:00:00Z"}',
      // A malformed trigger skips the row entirely — J3 records no advisory.
      '{"schema":"session-failover.v1","event":"session_handoff_advisory","job":"J3","lane":"claude","trigger":"sideways","target":null,"ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J3","lane":"claude","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.handoffs).toHaveLength(1);
    expect(report.handoffs[0]).toMatchObject({
      trigger: 'rate-limit', lane: 'claude', target: null,
      jobs: 2, resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
      landed: 0, diverged: 0,
    });
  });
});
