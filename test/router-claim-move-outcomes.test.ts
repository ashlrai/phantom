import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  CLAIM_MOVE_OUTCOMES_MAX_CELLS,
  foldClaimMoveOutcomes,
} from '../src/core/router/claim-move-outcomes.js';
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
    lane_hint: null, lane_override: null, claimed: false,
    sublane: null, ab: null, arm: null,
    merged: true, reverted: null, ci_first_pass: true, cost_usd: 1.5, pool_pct_used: null, wall_s: 600,
    tokens_total: null, acus: null, tokens_in: null, tokens_out: null,
    tokens_cache_read: null, tokens_cache_write: null,
    usage_source: null, usage_missing: null,
    ttm_s: null, queue_wait_s: null, ci_wall_s: null, publish_wait_s: null, empty: null, diff_files: null, diff_lines: null,
    exit_code: null, failure_class: null, empty_class: null, empty_tag: null,
    dupcheck_action: null, dupcheck_confidence: null, dupcheck_tag: null,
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
    dupcheck_state: 'missing', dupcheck_truncated: false,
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

/** A recorded claim-side lane move: the pair plus whatever verdict fields the test needs. */
const move = (hint: string | null, lane: string | null, reason = 'resource_fit', over: Partial<RouterOutcome> = {}): Partial<RouterOutcome> => ({
  lane_hint: hint,
  lane_override: reason,
  lane,
  ...over,
});

describe('foldClaimMoveOutcomes', () => {
  it('returns no cells for an empty set or outcomes whose standing claim recorded no move', () => {
    expect(foldClaimMoveOutcomes([])).toEqual([]);
    expect(foldClaimMoveOutcomes([
      outcome('A'),
      outcome('B', { lane: 'beta' }),
      // An on-hint claim clears the pair — lane_override null joins no cell.
      outcome('C', { lane_override: null, lane_hint: null }),
    ])).toEqual([]);
  });

  it('tallies jobs, the outcome block, the reason mix and the market fidelity counts per recorded (hint → lane) pair', () => {
    const cells = foldClaimMoveOutcomes([
      // claude → codex via resource_fit; the job ran codex and merged,
      // and the market's newest decision recorded the same move.
      outcome('A', move('claude', 'codex', 'resource_fit', {
        market_preferred: 'claude', market_lane: 'codex',
        merged: true, reverted: null,
        ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false,
      })),
      // Same pair via preferred_lane_fallback; ran codex, closed
      // unmerged, and the market recorded a different pair — diverged.
      outcome('B', move('claude', 'codex', 'preferred_lane_fallback', {
        market_preferred: 'claude', market_lane: 'alpha',
        merged: false, reverted: null,
        ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true,
      })),
      // Same pair, merged then reverted; no market decision at all —
      // neither fidelity count.
      outcome('C', move('claude', 'codex', 'resource_fit', {
        merged: true, reverted: true,
        ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      })),
      // claude → alpha via batch_session; the market routed nowhere —
      // no comparable pair, neither fidelity count.
      outcome('D', move('claude', 'alpha', 'batch_session', {
        market_preferred: 'claude', market_lane: null,
        merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      })),
      // null → codex: an override reason with no recorded hint; the
      // market's open-hint decision chose codex — the claim's hint
      // half is unrecorded so no fidelity comparison joins.
      outcome('E', move(null, 'codex', 'unknown_preference', {
        market_preferred: null, market_lane: 'codex',
        lane: 'codex', merged: true, reverted: null,
      })),
      // No recorded move joins no cell.
      outcome('F'),
    ]);
    expect(cells).toHaveLength(3);
    const pair = cells.find((c) => c.lane_hint === 'claude' && c.lane === 'codex')!;
    expect(pair).toMatchObject({
      lane_hint: 'claude', lane: 'codex',
      jobs: 3, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      market_matched: 1, market_diverged: 1,
    });
    // resource_fit leads on jobs; preferred_lane_fallback follows.
    expect(pair.reasons).toEqual([
      { reason: 'resource_fit', jobs: 2 },
      { reason: 'preferred_lane_fallback', jobs: 1 },
    ]);
    const batch = cells.find((c) => c.lane_hint === 'claude' && c.lane === 'alpha')!;
    expect(batch).toMatchObject({
      jobs: 1, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      reasons: [{ reason: 'batch_session', jobs: 1 }],
      market_matched: 0, market_diverged: 0,
    });
    const unhinted = cells.find((c) => c.lane_hint === null && c.lane === 'codex')!;
    expect(unhinted).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1,
      reasons: [{ reason: 'unknown_preference', jobs: 1 }],
      market_matched: 0, market_diverged: 0,
    });
    // Largest cell first.
    expect(cells[0]).toBe(pair);
  });

  it('keeps merge_rate and every mean null when nothing recorded them', () => {
    const cells = foldClaimMoveOutcomes([
      outcome('A', move('claude', 'codex', 'resource_fit', {
        merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      })),
      outcome('B', move('claude', 'codex', 'resource_fit', {
        merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      })),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      reasons: [{ reason: 'resource_fit', jobs: 2 }],
      market_matched: 0, market_diverged: 0,
    });
  });

  it('counts market fidelity only when both pairs are fully recorded on both sides', () => {
    const cells = foldClaimMoveOutcomes([
      // Fully recorded and equal — matched.
      outcome('A', move('claude', 'codex', 'resource_fit', {
        market_preferred: 'claude', market_lane: 'codex',
      })),
      // Fully recorded and different — diverged.
      outcome('B', move('claude', 'codex', 'resource_fit', {
        market_preferred: 'codex', market_lane: 'alpha',
      })),
      // Market routed nowhere — no comparable chosen lane.
      outcome('C', move('claude', 'codex', 'resource_fit', {
        market_preferred: 'claude', market_lane: null,
      })),
      // Open market hint — no comparable preferred lane.
      outcome('D', move('claude', 'codex', 'resource_fit', {
        market_preferred: null, market_lane: 'codex',
      })),
      // No market decision at all.
      outcome('E', move('claude', 'codex', 'resource_fit')),
      // Unrecorded claim hint — the claim pair itself is partial.
      outcome('F', move(null, 'codex', 'resource_fit', {
        market_preferred: null, market_lane: 'codex',
      })),
      // Unrecorded standing lane — the claim pair is partial.
      outcome('G', move('claude', null, 'resource_fit', {
        lane: null,
        market_preferred: 'claude', market_lane: 'codex',
      })),
    ]);
    const pair = cells.find((c) => c.lane_hint === 'claude' && c.lane === 'codex')!;
    expect(pair).toMatchObject({ jobs: 5, market_matched: 1, market_diverged: 1 });
    // (null → codex) and (claude → null) each collect their own cell.
    expect(cells.find((c) => c.lane_hint === null && c.lane === 'codex')).toMatchObject({
      jobs: 1, market_matched: 0, market_diverged: 0,
    });
    expect(cells.find((c) => c.lane_hint === 'claude' && c.lane === null)).toMatchObject({
      jobs: 1, market_matched: 0, market_diverged: 0,
    });
  });

  it('keys cells on the recorded pair — the same ran lane under different hints never blends', () => {
    const cells = foldClaimMoveOutcomes([
      outcome('A', move('claude', 'codex')),
      outcome('B', move('codex', 'codex')),
      outcome('C', move('claude', 'alpha')),
      outcome('D', move('claude', 'codex')),
    ]);
    expect(cells).toHaveLength(3);
    const byKey = new Map(cells.map((c) => [`${c.lane_hint}|${c.lane}`, c]));
    expect(byKey.get('claude|codex')).toMatchObject({ jobs: 2 });
    expect(byKey.get('codex|codex')).toMatchObject({ jobs: 1 });
    expect(byKey.get('claude|alpha')).toMatchObject({ jobs: 1 });
  });

  it('orders cells by jobs descending then the recorded pair with null halves first', () => {
    const cells = foldClaimMoveOutcomes([
      outcome('A', move('claude', 'codex')),
      outcome('B', move(null, 'codex')),
      outcome('C', move('claude', 'alpha')),
      outcome('D', move(null, 'alpha')),
      outcome('E', move(null, 'alpha')),
    ]);
    // (null → alpha) leads on jobs; the three single-job cells break
    // on hint ('' before 'claude') then lane ('' before names).
    expect(cells.map((c) => `${c.lane_hint}|${c.lane}`)).toEqual([
      'null|alpha', 'null|codex', 'claude|alpha', 'claude|codex',
    ]);
  });

  it('caps the cell list at CLAIM_MOVE_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: CLAIM_MOVE_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, move(`hint-${i}`, `lane-${i}`)));
    // One cell with two jobs outranks every single-job cell.
    outcomes.push(outcome('JX', move('big', 'big')));
    outcomes.push(outcome('JY', move('big', 'big')));
    const cells = foldClaimMoveOutcomes(outcomes);
    expect(cells).toHaveLength(CLAIM_MOVE_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ lane_hint: 'big', lane: 'big', jobs: 2 });
  });
});

describe('router outcomes claim_moves block', () => {
  it('reports move tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', move('claude', 'codex', 'resource_fit', { merged: true })),
        outcome('B', move('claude', 'codex', 'resource_fit', { merged: false })),
        outcome('C', move('claude', 'alpha', 'batch_session', { merged: null })),
        outcome('D'),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.claim_moves).toHaveLength(2);
    const pair = report.claim_moves.find((c) => c.lane === 'codex')!;
    expect(pair).toMatchObject({
      lane_hint: 'claude', jobs: 2, resolved: 2, held: 1, merge_rate: 0.5,
      reasons: [{ reason: 'resource_fit', jobs: 2 }],
      market_matched: 0, market_diverged: 0,
    });
    const batch = report.claim_moves.find((c) => c.lane === 'alpha')!;
    expect(batch).toMatchObject({
      lane_hint: 'claude', jobs: 1, resolved: 0, merge_rate: null,
      reasons: [{ reason: 'batch_session', jobs: 1 }],
    });
  });

  it('renders one text line per move cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', move('claude', 'codex', 'resource_fit', {
          market_preferred: 'claude', market_lane: 'codex',
          merged: true, reverted: false, ci_first_pass: true,
          cost_usd: 1.5, wall_s: 600, empty: true,
        })),
        outcome('B', move('claude', 'codex', 'preferred_lane_fallback', {
          market_preferred: 'claude', market_lane: 'alpha',
          merged: false, reverted: null, ci_first_pass: false,
          cost_usd: 3, wall_s: 900, empty: false,
        })),
        outcome('C', move('claude', 'alpha', 'batch_session', {
          merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
        })),
        outcome('D'),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('lane_hint='));
    expect(blockLines).toEqual([
      'lane_hint=claude lane=codex jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=0.5 (2 known) cost_usd_mean=2.25 wall_s_mean=750 empty=0.5 (2 known) reasons=preferred_lane_fallback:1+resource_fit:1 market_matched=1 market_diverged=1',
      'lane_hint=claude lane=alpha jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=unknown cost_usd_mean=unknown wall_s_mean=unknown empty=unknown reasons=batch_session:1 market_matched=0 market_diverged=0',
    ]);
    // Move lines precede the per-job outcome rows.
    const afterMoves = lines.slice(lines.indexOf(blockLines[1]!) + 1);
    expect(afterMoves.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line still carries the folded move labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('lane_hint=claude');
    expect(lines.find((l) => l.startsWith('A '))).toContain('lane_override=resource_fit');
  });

  it('stays empty when no retained outcome recorded a claim lane move', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A'), outcome('B', { lane: 'beta' })],
    }), 100);
    expect(report.claim_moves).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('lane_hint='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger and work-market ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-claim-move-'));
    roots.push(root);
    const runs = join(root, 'runs');
    const ashlar = join(root, 'ashlr');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    mkdirSync(join(ashlar, 'fleet'), { recursive: true });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // M1 hinted claude, claim overrode to codex for resource_fit,
      // job ran codex and merged.
      '{"job":"M1","event":"claim","lane":"codex","lane_hint":"claude","lane_override":"resource_fit","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"M1","lane":"codex","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // M2 hinted claude, claim overrode to alpha, job ran alpha and closed.
      '{"job":"M2","event":"claim","lane":"alpha","lane_hint":"claude","lane_override":"resource_fit","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"M2","lane":"alpha","phase":"CLOSED","ts":"2026-11-01T01:10:00Z"}',
      // M3 batch member: own lane beta, session lane gamma.
      '{"job":"M3","event":"batch_claim","lane":"gamma","lane_hint":"beta","lane_override":"batch_session","batch":"RQ-BATCH-x","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"M3","lane":"gamma","phase":"MERGED","ts":"2026-11-01T01:20:00Z","mergedAt":"2026-11-01T02:20:00Z"}',
      // M4 on-hint claim — lane_override absent clears any pair, joins no cell.
      '{"job":"M4","event":"claim","lane":"delta","lane_hint":"delta","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"M4","lane":"delta","phase":"MERGED","ts":"2026-11-01T01:30:00Z"}',
      // M5 the claim recorded an override reason with no usable hint.
      '{"job":"M5","event":"claim","lane":"epsilon","lane_override":"unknown_preference","ts":"2026-11-01T00:40:00Z"}',
      '{"job":"M5","lane":"epsilon","phase":"CLOSED","ts":"2026-11-01T01:40:00Z"}',
      // M6 a later on-hint claim supersedes the earlier override —
      // the standing pair is cleared, joins no cell.
      '{"job":"M6","event":"claim","lane":"zeta","lane_hint":"claude","lane_override":"resource_fit","ts":"2026-11-01T00:50:00Z"}',
      '{"job":"M6","event":"claim","lane":"zeta","ts":"2026-11-01T00:55:00Z"}',
      '{"job":"M6","lane":"zeta","phase":"MERGED","ts":"2026-11-01T01:50:00Z"}',
    ].join('\n'));
    writeFileSync(join(runs, 'metrics', 'work-market.jsonl'), [
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'M1', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'claude', chosen_lane: 'codex',
        override: { reason: 'resource_fit' }, reason_codes: ['preferred_lane'],
        rejected_lanes: [{ lane: 'claude', reason_codes: ['quota_exhausted'] }],
      }),
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'M2', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'claude', chosen_lane: 'alpha',
        override: { reason: 'resource_fit' }, reason_codes: ['healthy_capacity'],
        rejected_lanes: [],
      }),
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: ashlar, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.claim_moves).toHaveLength(4);
    const byKey = new Map(report.claim_moves.map((c) => [`${c.lane_hint}|${c.lane}`, c]));
    // M1: claude → codex, merged; market recorded the same pair — matched.
    expect(byKey.get('claude|codex')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1,
      reasons: [{ reason: 'resource_fit', jobs: 1 }],
      market_matched: 1, market_diverged: 0,
    });
    // M2: claude → alpha, closed unmerged; market chose alpha too — matched.
    expect(byKey.get('claude|alpha')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, merge_rate: 0,
      reasons: [{ reason: 'resource_fit', jobs: 1 }],
      market_matched: 1, market_diverged: 0,
    });
    // M3's batch move keys on its own (beta → gamma) pair.
    expect(byKey.get('beta|gamma')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1,
      reasons: [{ reason: 'batch_session', jobs: 1 }],
      market_matched: 0, market_diverged: 0,
    });
    // M5: override reason with no recorded hint — (null → epsilon).
    expect(byKey.get('null|epsilon')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, merge_rate: 0,
      reasons: [{ reason: 'unknown_preference', jobs: 1 }],
    });
    // M4 (on-hint) and M6 (superseded override) join no cell.
    expect(report.claim_moves.reduce((n, c) => n + c.jobs, 0)).toBe(4);
  });
});
