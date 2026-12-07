import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  COVER_OUTCOMES_MAX_CELLS,
  foldCoverOutcomes,
} from '../src/core/router/cover-outcomes.js';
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

describe('foldCoverOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded cover link', () => {
    expect(foldCoverOutcomes([])).toEqual([]);
    expect(foldCoverOutcomes([
      outcome('A', { deferred: true, defer_reason: 'files_and_tests_exist', defer_repeat_of: null }),
      outcome('B', { noop: true, noop_reason: 'already-merged', noop_repeat_of: null }),
      outcome('C', { deferred: null, defer_reason: 'duplicate-request', defer_repeat_of: 'J0' }),
      // A superseded verdict reads false — its standing verdict is "not
      // held"/"not a no-op", so a stale repeat_of joins no cell.
      outcome('D', { deferred: false, defer_reason: 'duplicate-request', defer_repeat_of: 'J0' }),
      outcome('E', { noop: false, noop_reason: 'recut-already-merged', noop_repeat_of: 'J0' }),
    ])).toEqual([]);
  });

  it('joins each distinct cited cover to its standing merge verdict per (kind, reason)', () => {
    const cells = foldCoverOutcomes([
      // The cited covers.
      outcome('C1', { merged: true }),
      outcome('C2', { merged: true, reverted: true }),
      outcome('C3', { merged: false }),
      outcome('C4', { merged: null }),
      // C5 is never an outcome — absent from the retained window.
      // duplicate-request holds: A and D cite the same cover C1 — it
      // counts once; B cites the reverted cover C2.
      outcome('A', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C1', merged: null }),
      outcome('B', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C2', merged: null }),
      outcome('D', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C1', merged: null }),
      outcome('E', { deferred: true, defer_reason: 'recut-in-flight', defer_repeat_of: 'C3', merged: null }),
      // active-attempt defers name the job itself — self-links join no cover verdict.
      outcome('F', { deferred: true, defer_reason: 'active-attempt', defer_repeat_of: 'F', merged: null }),
      outcome('G', { deferred: true, defer_reason: 'active-attempt', defer_repeat_of: 'G', merged: null }),
      // No-op verdicts cite covers under their own kind.
      outcome('H', { noop: true, noop_reason: 'recut-already-merged', noop_repeat_of: 'C4', merged: null }),
      outcome('I', { noop: true, noop_reason: 'recut-already-merged', noop_repeat_of: 'C5', merged: null }),
      outcome('J', { noop: true, noop_reason: null, noop_repeat_of: 'C1', merged: null }),
    ]);
    expect(cells.map((c) => `${c.kind}:${c.reason}`)).toEqual([
      'defer:duplicate-request', 'defer:active-attempt', 'noop:recut-already-merged',
      'defer:recut-in-flight', 'noop:unlabeled',
    ]);
    const dup = cells[0]!;
    expect(dup).toMatchObject({
      kind: 'defer', reason: 'duplicate-request',
      links: 3, self_links: 0, covers: 2,
      cover_known: 2, cover_absent: 0,
      cover_open: 0, cover_closed: 0, cover_held: 1, cover_reverted: 1,
      cover_resolved: 2, cover_merge_rate: 0.5,
    });
    expect(cells[1]).toMatchObject({
      kind: 'defer', reason: 'active-attempt',
      links: 2, self_links: 2, covers: 0,
      cover_known: 0, cover_absent: 0,
      cover_open: 0, cover_closed: 0, cover_held: 0, cover_reverted: 0,
      cover_resolved: 0, cover_merge_rate: null,
    });
    expect(cells[2]).toMatchObject({
      kind: 'noop', reason: 'recut-already-merged',
      links: 2, self_links: 0, covers: 2,
      cover_known: 1, cover_absent: 1,
      cover_open: 1, cover_closed: 0, cover_held: 0, cover_reverted: 0,
      cover_resolved: 0, cover_merge_rate: null,
    });
    expect(cells[3]).toMatchObject({
      kind: 'defer', reason: 'recut-in-flight',
      links: 1, self_links: 0, covers: 1,
      cover_known: 1, cover_absent: 0,
      cover_open: 0, cover_closed: 1, cover_held: 0, cover_reverted: 0,
      cover_resolved: 1, cover_merge_rate: 0,
    });
    // A no-op citing a held cover under no recorded reason buckets as
    // unlabeled — the same cover C1 the defer cell counted, per-cell.
    expect(cells[4]).toMatchObject({
      kind: 'noop', reason: 'unlabeled',
      links: 1, self_links: 0, covers: 1,
      cover_known: 1, cover_absent: 0,
      cover_open: 0, cover_closed: 0, cover_held: 1, cover_reverted: 0,
      cover_resolved: 1, cover_merge_rate: 1,
    });
  });

  it('keeps cover_merge_rate null when no known cover recorded a merge verdict', () => {
    const cells = foldCoverOutcomes([
      outcome('C1', { merged: null }),
      outcome('A', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C1' }),
      outcome('B', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C9' }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      links: 2, covers: 2, cover_known: 1, cover_absent: 1,
      cover_open: 1, cover_resolved: 0, cover_merge_rate: null,
    });
  });

  it('orders cells by links then kind then reason deterministically', () => {
    const cells = foldCoverOutcomes([
      outcome('A', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C1' }),
      outcome('B', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C2' }),
      outcome('C', { noop: true, noop_reason: 'already-merged', noop_repeat_of: 'C3' }),
      outcome('D', { noop: true, noop_reason: 'already-merged', noop_repeat_of: 'C4' }),
      outcome('E', { deferred: true, defer_reason: 'recut-in-flight', defer_repeat_of: 'C5' }),
    ]);
    expect(cells.map((c) => `${c.kind}:${c.reason}`)).toEqual([
      'defer:duplicate-request', 'noop:already-merged', 'defer:recut-in-flight',
    ]);
  });

  it('caps the cell list at COVER_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: COVER_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { deferred: true, defer_reason: `r-${i}`, defer_repeat_of: `C${i}` }));
    outcomes.push(outcome('JX', { deferred: true, defer_reason: 'r-big', defer_repeat_of: 'CX' }));
    outcomes.push(outcome('JY', { deferred: true, defer_reason: 'r-big', defer_repeat_of: 'CY' }));
    const cells = foldCoverOutcomes(outcomes);
    expect(cells).toHaveLength(COVER_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ kind: 'defer', reason: 'r-big', links: 2 });
  });
});

describe('router outcomes covers block', () => {
  it('reports cover links folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('C1', { merged: true }),
        outcome('A', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C1', merged: null }),
        outcome('B', { noop: true, noop_reason: 'recut-already-merged', noop_repeat_of: 'C9', merged: null }),
        outcome('C', { deferred: false }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.covers).toHaveLength(2);
    const dup = report.covers.find((c) => c.kind === 'defer')!;
    expect(dup).toMatchObject({
      reason: 'duplicate-request', links: 1, self_links: 0, covers: 1,
      cover_known: 1, cover_absent: 0, cover_held: 1, cover_resolved: 1, cover_merge_rate: 1,
    });
    const noop = report.covers.find((c) => c.kind === 'noop')!;
    expect(noop).toMatchObject({
      reason: 'recut-already-merged', links: 1, covers: 1,
      cover_known: 0, cover_absent: 1, cover_resolved: 0, cover_merge_rate: null,
    });
  });

  it('renders one text line per (kind, reason) before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('C1', { merged: true, reverted: true }),
        outcome('A', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C1', merged: null }),
        outcome('B', { deferred: true, defer_reason: 'active-attempt', defer_repeat_of: 'B', merged: null }),
        outcome('C', { deferred: false }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const coverLines = lines.filter((l) => l.startsWith('cover_kind='));
    expect(coverLines).toEqual([
      'cover_kind=defer cover_reason=active-attempt links=1 self_links=1 covers=0 cover_known=0 cover_absent=0 cover_open=0 cover_closed=0 cover_held=0 cover_reverted=0 cover_resolved=0 cover_merge_rate=unknown',
      'cover_kind=defer cover_reason=duplicate-request links=1 self_links=0 covers=1 cover_known=1 cover_absent=0 cover_open=0 cover_closed=0 cover_held=0 cover_reverted=1 cover_resolved=1 cover_merge_rate=0',
    ]);
    // Cover lines precede the per-job outcome rows.
    const afterCovers = lines.slice(lines.indexOf(coverLines[1]!) + 1);
    expect(afterCovers.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded link labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('defer_repeat_of=C1');
  });

  it('stays empty when no retained outcome recorded a covering job', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { deferred: true, defer_reason: 'files_and_tests_exist', defer_repeat_of: null }),
        outcome('B', { noop: true, noop_reason: 'already-merged', noop_repeat_of: null }),
        outcome('C', { deferred: false }),
      ],
    }), 100);
    expect(report.covers).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('cover_kind='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-covers-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // J1 merged — the cover J2's duplicate-request hold cites.
      '{"job":"J1","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","lane":"claude","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z"}',
      '{"job":"J2","event":"dispatch_deferred","repo":"phantom","reason":"duplicate-request","repeatOf":"J1","ts":"2026-11-01T03:00:00Z"}',
      // J3 deferred behind the in-flight recut owner J4, which closed unmerged.
      '{"job":"J4","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"J4","lane":"claude","phase":"CLOSED","ts":"2026-11-01T04:00:00Z"}',
      '{"job":"J3","event":"recut_admission","repo":"phantom","action":"defer","reason":"recut-in-flight","repeatOf":"J4","ts":"2026-11-01T03:45:00Z"}',
      // J5 no-oped as recut-already-merged citing J6, which merged then reverted.
      '{"job":"J6","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:45:00Z"}',
      '{"job":"J6","lane":"claude","phase":"MERGED","ts":"2026-11-01T01:30:00Z","mergedAt":"2026-11-01T02:30:00Z"}',
      '{"job":"J6","reverted":true,"ts":"2026-11-01T05:00:00Z"}',
      '{"job":"J5","event":"outcome","state":"DONE-NOOP","repo":"phantom","reason":"recut-already-merged","repeatOf":"J6","launched":false,"ts":"2026-11-01T05:30:00Z"}',
      // J7's active-attempt hold names itself — a self-link.
      '{"job":"J7","event":"dispatch_deferred","repo":"phantom","reason":"active-attempt","repeatOf":"J7","ts":"2026-11-01T03:50:00Z"}',
      // J8's no-op cites a cover that aged out of the window.
      '{"job":"J8","event":"outcome","state":"DONE-NOOP","repo":"phantom","reason":"recut-already-merged","repeatOf":"J-OLD","launched":false,"ts":"2026-11-01T06:00:00Z"}',
      // J9's hold was superseded by a later dispatch — it joins no cell.
      '{"job":"J9","event":"dispatch_deferred","repo":"phantom","reason":"duplicate-request","repeatOf":"J1","ts":"2026-11-01T03:55:00Z"}',
      '{"job":"J9","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T04:10:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.covers).toHaveLength(4);
    const byCell = new Map(report.covers.map((c) => [`${c.kind}:${c.reason}`, c]));
    // J2 held for a duplicate whose cover J1 merged — the dedupe
    // cited work that landed.
    expect(byCell.get('defer:duplicate-request')).toMatchObject({
      links: 1, self_links: 0, covers: 1,
      cover_known: 1, cover_absent: 0,
      cover_open: 0, cover_closed: 0, cover_held: 1, cover_reverted: 0,
      cover_resolved: 1, cover_merge_rate: 1,
    });
    // J3's recut defer cited J4, which closed unmerged — the cover
    // died, so the hold's precision is in question.
    expect(byCell.get('defer:recut-in-flight')).toMatchObject({
      links: 1, covers: 1, cover_known: 1, cover_closed: 1,
      cover_resolved: 1, cover_merge_rate: 0,
    });
    // J7's active-attempt hold names itself — self_links only.
    expect(byCell.get('defer:active-attempt')).toMatchObject({
      links: 1, self_links: 1, covers: 0, cover_merge_rate: null,
    });
    // J5 and J8 no-oped citing J6 (reverted) and J-OLD (absent).
    expect(byCell.get('noop:recut-already-merged')).toMatchObject({
      links: 2, covers: 2, cover_known: 1, cover_absent: 1,
      cover_open: 0, cover_closed: 0, cover_held: 0, cover_reverted: 1,
      cover_resolved: 1, cover_merge_rate: 0,
    });
  });
});
