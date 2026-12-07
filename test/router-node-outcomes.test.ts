import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  NODE_OUTCOMES_MAX_CELLS,
  foldNodeOutcomes,
} from '../src/core/router/node-outcomes.js';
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

describe('foldNodeOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded node verdict', () => {
    expect(foldNodeOutcomes([])).toEqual([]);
    expect(foldNodeOutcomes([
      outcome('A', { node_outcome: null, node_id: null, node_pack: null }),
      // A recorded verdict joins its node's cell even when the job
      // recorded no other outcome evidence.
      outcome('B', { node_outcome: 'succeeded', node_id: 'node-a', node_pack: 'shell-check', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ])).toHaveLength(1);
    expect(foldNodeOutcomes([
      outcome('A', { node_outcome: null }),
      outcome('B', { node_outcome: null, node_id: 'node-a' }),
    ])).toEqual([]);
  });

  it('tallies jobs, the verdict mix and the outcome block per recorded node', () => {
    const cells = foldNodeOutcomes([
      outcome('A', { node_outcome: 'succeeded', node_id: 'node-a', node_pack: 'shell-check', merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false }),
      outcome('B', { node_outcome: 'fenced', node_id: 'node-a', node_pack: 'omlx-chat', merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { node_outcome: 'succeeded', node_id: 'node-a', node_pack: null, merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { node_outcome: 'failed', node_id: 'node-b', node_pack: 'shell-check', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // No recorded verdict joins no cell.
      outcome('E', { node_outcome: null, node_id: 'node-a' }),
    ]);
    expect(cells).toHaveLength(2);
    const a = cells.find((c) => c.node_id === 'node-a')!;
    expect(a).toMatchObject({
      node_id: 'node-a', jobs: 3, succeeded: 2, fenced: 1, failed: 0,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      pack_known: 2,
    });
    const b = cells.find((c) => c.node_id === 'node-b')!;
    expect(b).toMatchObject({
      node_id: 'node-b', jobs: 1, succeeded: 0, fenced: 0, failed: 1,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      pack_known: 1,
    });
    // Largest cell first.
    expect(cells[0]!.node_id).toBe('node-a');
  });

  it('buckets verdicts whose runner row recorded no usable node under unlabeled', () => {
    const cells = foldNodeOutcomes([
      outcome('A', { node_outcome: 'succeeded', node_id: null, node_pack: 'shell-check' }),
      outcome('B', { node_outcome: 'failed', node_id: null, node_pack: null }),
      outcome('C', { node_outcome: 'succeeded', node_id: 'node-a' }),
    ]);
    expect(cells.map((c) => [c.node_id, c.jobs])).toEqual([
      ['unlabeled', 2], ['node-a', 1],
    ]);
    const unlabeled = cells.find((c) => c.node_id === 'unlabeled')!;
    expect(unlabeled).toMatchObject({ succeeded: 1, fenced: 0, failed: 1, pack_known: 1 });
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldNodeOutcomes([
      outcome('A', { node_outcome: 'fenced', node_id: 'node-a', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { node_outcome: 'fenced', node_id: 'node-a', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      node_id: 'node-a', jobs: 2, succeeded: 0, fenced: 2, failed: 0,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      pack_known: 0,
    });
  });

  it('orders cells by jobs then node id, unlabeled last on ties', () => {
    const cells = foldNodeOutcomes([
      outcome('A', { node_outcome: 'succeeded', node_id: 'node-b' }),
      outcome('B', { node_outcome: 'succeeded', node_id: 'node-a' }),
      outcome('C', { node_outcome: 'succeeded', node_id: 'node-a' }),
      outcome('D', { node_outcome: 'succeeded', node_id: null }),
      outcome('E', { node_outcome: 'succeeded', node_id: null }),
    ]);
    expect(cells.map((c) => c.node_id)).toEqual([
      'node-a', 'unlabeled', 'node-b',
    ]);
  });

  it('caps the cell list at NODE_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: NODE_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { node_outcome: 'succeeded', node_id: `n-${i}` }));
    outcomes.push(outcome('JX', { node_outcome: 'succeeded', node_id: 'n-big' }));
    outcomes.push(outcome('JY', { node_outcome: 'succeeded', node_id: 'n-big' }));
    const cells = foldNodeOutcomes(outcomes);
    expect(cells).toHaveLength(NODE_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ node_id: 'n-big', jobs: 2 });
  });
});

describe('router outcomes nodes block', () => {
  it('reports node tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { node_outcome: 'succeeded', node_id: 'node-a', node_pack: 'shell-check', merged: true, reverted: false, empty: true }),
        outcome('B', { node_outcome: 'fenced', node_id: 'node-a', node_pack: 'omlx-chat', merged: false }),
        outcome('C', { node_outcome: 'failed', node_id: 'node-b', node_pack: 'shell-check', merged: null, empty: null }),
        outcome('D', { node_outcome: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.nodes).toHaveLength(2);
    const a = report.nodes.find((c) => c.node_id === 'node-a')!;
    expect(a).toMatchObject({ jobs: 2, succeeded: 1, fenced: 1, failed: 0, resolved: 2, held: 1, merge_rate: 0.5, pack_known: 2 });
    const b = report.nodes.find((c) => c.node_id === 'node-b')!;
    expect(b).toMatchObject({ jobs: 1, succeeded: 0, fenced: 0, failed: 1, resolved: 0, merge_rate: null });
  });

  it('renders one text line per node before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { node_outcome: 'succeeded', node_id: 'node-a', node_pack: 'shell-check', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { node_outcome: 'fenced', node_id: null, node_pack: null, merged: null, empty: null }),
        outcome('C', { node_outcome: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('node_id='));
    expect(blockLines).toEqual([
      'node_id=node-a jobs=1 succeeded=1 fenced=0 failed=0 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) pack_known=1',
      'node_id=unlabeled jobs=1 succeeded=0 fenced=1 failed=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown pack_known=0',
    ]);
    // Node lines precede the per-job outcome rows; the merge_signals and wall_times
    // blocks may render between them and the rows.
    const afterNodes = lines.slice(lines.indexOf(blockLines[1]!) + 1);
    expect(afterNodes.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded node labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('node_outcome=succeeded');
    expect(lines.find((l) => l.startsWith('A '))).toContain('node_id=node-a');
    expect(lines.find((l) => l.startsWith('B '))).toContain('node_id=unknown');
  });

  it('stays empty when no retained outcome recorded a node verdict', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { node_outcome: null }), outcome('B', { node_outcome: null, node_id: 'node-a' })],
    }), 100);
    expect(report.nodes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('node_id='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-nodes-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // N1 ran on node-a and succeeded, then merged through the queue.
      '{"job":"N1","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"schema":"phm-node-runner.v1","event":"finish","job":"N1:tok-1","jobId":"N1","node":"node-a","pack":"shell-check","outcome":"succeeded","ts":"2026-11-01T00:05:00Z"}',
      '{"job":"N1","lane":"codex","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // N2 fenced on node-a — the lease was lost mid-run — and never resolved.
      '{"job":"N2","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:10:00Z"}',
      '{"schema":"phm-node-runner.v1","event":"finish","job":"N2:tok-2","jobId":"N2","node":"node-a","pack":"omlx-chat","outcome":"fenced","ts":"2026-11-01T00:15:00Z"}',
      // N3 failed on node-b — the pack errored before staging.
      '{"job":"N3","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:20:00Z"}',
      '{"schema":"phm-node-runner.v1","event":"finish","job":"N3:tok-3","jobId":"N3","node":"node-b","pack":"shell-check","outcome":"failed","ts":"2026-11-01T00:25:00Z"}',
      // N4's newest runner row superseded an earlier fenced attempt on
      // node-b with a succeeded verdict — the standing record wins.
      '{"job":"N4","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:30:00Z"}',
      '{"schema":"phm-node-runner.v1","event":"finish","job":"N4:tok-4a","jobId":"N4","node":"node-b","pack":"shell-check","outcome":"fenced","ts":"2026-11-01T00:35:00Z"}',
      '{"schema":"phm-node-runner.v1","event":"finish","job":"N4:tok-4b","jobId":"N4","node":"node-b","pack":"shell-check","outcome":"succeeded","ts":"2026-11-01T00:40:00Z"}',
      // N5's verdict recorded no usable node label — it buckets under
      // unlabeled rather than dropping.
      '{"job":"N5","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:50:00Z"}',
      '{"schema":"phm-node-runner.v1","event":"finish","job":"N5:tok-5","jobId":"N5","node":"bad node!","pack":"shell-check","outcome":"failed","ts":"2026-11-01T00:55:00Z"}',
      // N6 never touched the node pool — no runner row, joins no cell.
      '{"job":"N6","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T01:00:00Z"}',
      // N7's runner row names an out-of-vocabulary verdict — the fold
      // skips it entirely, so N7 joins no cell either.
      '{"job":"N7","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T01:10:00Z"}',
      '{"schema":"phm-node-runner.v1","event":"finish","job":"N7:tok-7","jobId":"N7","node":"node-a","pack":"shell-check","outcome":"completed","ts":"2026-11-01T01:15:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.nodes).toHaveLength(3);
    const byNode = new Map(report.nodes.map((c) => [c.node_id, c]));
    expect(byNode.get('node-a')).toMatchObject({
      jobs: 2, succeeded: 1, fenced: 1, failed: 0,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.25,
      wall_known: 1, wall_s_mean: 900,
      pack_known: 2,
    });
    expect(byNode.get('node-b')).toMatchObject({
      jobs: 2, succeeded: 1, fenced: 0, failed: 1,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      pack_known: 2,
    });
    expect(byNode.get('unlabeled')).toMatchObject({
      jobs: 1, succeeded: 0, fenced: 0, failed: 1, pack_known: 1,
    });
    // N6 (no runner row) and N7 (out-of-vocabulary verdict) join no cell.
    expect(report.nodes.reduce((n, c) => n + c.jobs, 0)).toBe(5);
  });
});
