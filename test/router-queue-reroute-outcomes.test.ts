import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  QUEUE_REROUTE_OUTCOMES_MAX_CELLS,
  foldQueueRerouteOutcomes,
} from '../src/core/router/queue-reroute-outcomes.js';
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
    market_rejected: null, market_view: null,
    queue_reroute_from: null, queue_reroute_to: null, queue_reroute_reasons: null,
    queue_reroute_deadline_at: null,
    handoff_trigger: null, handoff_lane: null, handoff_target: null,
    provider_wall_trigger: null, provider_wall_pattern: null, provider_wall_lane: null,
    pool_kind: null, pool_mem_free_pct: null, pool_swap_gb: null,
    launch_mem_free_pct: null, launch_swap_gb: null,
    launch_fail_reason: null, launch_fail_class: null, launch_fail_action: null, launch_fail_attempt: null,
    node_outcome: null, node_id: null, node_pack: null,
    session_pool_outcome: null, session_pool_id: null,
    recovery_parent: null, recovery_reason: null,
    spawned_recovery: null, spawned_recovery_child: null,
    merge_queue: null, cross_review: null, review_load: null, red_master: null,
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

/** A recorded queue re-route: the pair plus whatever receipt fields the test needs. */
const reroute = (from: string | null, to: string | null, over: Partial<RouterOutcome> = {}): Partial<RouterOutcome> => ({
  queue_reroute_from: from,
  queue_reroute_to: to,
  queue_reroute_reasons: ['resource_plan_under_target', 'expiring_included_quota'],
  queue_reroute_deadline_at: '2026-11-01T05:00:00Z',
  ...over,
});

describe('foldQueueRerouteOutcomes', () => {
  it('returns no cells for an empty set or outcomes whose standing receipt recorded nothing', () => {
    expect(foldQueueRerouteOutcomes([])).toEqual([]);
    expect(foldQueueRerouteOutcomes([
      outcome('A'),
      outcome('B', { lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs, the outcome block, the reasons and the fidelity counts per recorded (from → to) pair', () => {
    const cells = foldQueueRerouteOutcomes([
      // claude → codex; the job ran on the target and merged.
      outcome('A', {
        ...reroute('claude', 'codex'),
        lane: 'codex', merged: true, reverted: null,
        ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false,
      }),
      // Same pair, ran on the target, closed unmerged.
      outcome('B', {
        ...reroute('claude', 'codex'),
        lane: 'codex', merged: false, reverted: null,
        ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true,
      }),
      // Same pair but the claim ran on the lane it was moved off —
      // diverged and ran_from.
      outcome('C', {
        ...reroute('claude', 'codex'),
        lane: 'claude', merged: true, reverted: true,
        ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      // null → beta: open work the re-route pointed at beta; lane
      // unrecorded — no fidelity count.
      outcome('D', {
        ...reroute(null, 'beta'),
        lane: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      // claude → gamma under the reset-bank reason; ran gamma, merged.
      outcome('E', {
        ...reroute('claude', 'gamma', { queue_reroute_reasons: ['resource_plan_under_target', 'expiring_reset_bank'] }),
        lane: 'gamma', merged: true, reverted: null,
      }),
      // No recorded receipt joins no cell.
      outcome('F'),
    ]);
    expect(cells).toHaveLength(3);
    const move = cells.find((c) => c.queue_reroute_from === 'claude' && c.queue_reroute_to === 'codex')!;
    expect(move).toMatchObject({
      queue_reroute_from: 'claude', queue_reroute_to: 'codex',
      jobs: 3, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      landed: 2, diverged: 1, ran_from: 1,
    });
    expect(move.reasons).toEqual([
      { reason: 'expiring_included_quota', jobs: 3 },
      { reason: 'resource_plan_under_target', jobs: 3 },
    ]);
    const open = cells.find((c) => c.queue_reroute_from === null && c.queue_reroute_to === 'beta')!;
    expect(open).toMatchObject({
      jobs: 1, resolved: 0, merge_rate: null, landed: 0, diverged: 0, ran_from: 0,
    });
    const bank = cells.find((c) => c.queue_reroute_to === 'gamma')!;
    expect(bank.reasons).toEqual([
      { reason: 'expiring_reset_bank', jobs: 1 },
      { reason: 'resource_plan_under_target', jobs: 1 },
    ]);
    // Largest cell first.
    expect(cells[0]).toBe(move);
  });

  it('keeps merge_rate and every mean null when nothing recorded them', () => {
    const cells = foldQueueRerouteOutcomes([
      outcome('A', {
        ...reroute('claude', 'codex'),
        lane: 'codex', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      outcome('B', {
        ...reroute('claude', 'codex'),
        lane: 'codex', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      landed: 2, diverged: 0, ran_from: 0,
    });
  });

  it('joins a cell on any recorded receipt half, keying both halves verbatim with nulls included', () => {
    // A receipt whose reasons and deadline stayed unrecorded still
    // names a move through its pair.
    const cells = foldQueueRerouteOutcomes([
      outcome('A', {
        queue_reroute_from: 'claude', queue_reroute_to: 'codex',
        queue_reroute_reasons: null, queue_reroute_deadline_at: null,
        lane: 'codex', merged: true,
      }),
      // A synthetic partial record — deadline only — still joins the
      // (null → null) cell rather than being guessed onto a pair.
      outcome('B', {
        queue_reroute_from: null, queue_reroute_to: null,
        queue_reroute_reasons: null, queue_reroute_deadline_at: '2026-11-01T05:00:00Z',
        lane: 'alpha', merged: false,
      }),
    ]);
    expect(cells).toHaveLength(2);
    const byKey = new Map(cells.map((c) => [`${c.queue_reroute_from}|${c.queue_reroute_to}`, c]));
    expect(byKey.get('claude|codex')).toMatchObject({ jobs: 1, landed: 1, reasons: [] });
    expect(byKey.get('null|null')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, merge_rate: 0, landed: 0, diverged: 0, ran_from: 0,
    });
  });

  it('keys cells on the recorded pair — the same target under different from-hints never blends', () => {
    const cells = foldQueueRerouteOutcomes([
      outcome('A', { ...reroute('claude', 'codex'), lane: 'codex' }),
      outcome('B', { ...reroute('codex', 'codex'), lane: 'delta' }),
      outcome('C', { ...reroute('claude', 'beta'), lane: 'beta' }),
      outcome('D', { ...reroute('claude', 'codex'), lane: 'alpha' }),
    ]);
    expect(cells).toHaveLength(3);
    const byKey = new Map(cells.map((c) => [`${c.queue_reroute_from}|${c.queue_reroute_to}`, c]));
    expect(byKey.get('claude|codex')).toMatchObject({ jobs: 2, landed: 1, diverged: 1 });
    expect(byKey.get('codex|codex')).toMatchObject({ jobs: 1, landed: 0, diverged: 1, ran_from: 0 });
    expect(byKey.get('claude|beta')).toMatchObject({ jobs: 1, landed: 1 });
  });

  it('counts ran_from only when the standing lane equals a recorded from-hint', () => {
    const cells = foldQueueRerouteOutcomes([
      // Ran back on the lane it was moved off.
      outcome('A', { ...reroute('claude', 'codex'), lane: 'claude' }),
      // Ran on a third lane — diverged but not ran_from.
      outcome('B', { ...reroute('claude', 'codex'), lane: 'alpha' }),
      // Open work has no from-hint — ran_from can never count.
      outcome('C', { ...reroute(null, 'codex'), lane: null }),
    ]);
    const byKey = new Map(cells.map((c) => [`${c.queue_reroute_from}|${c.queue_reroute_to}`, c]));
    expect(byKey.get('claude|codex')).toMatchObject({
      jobs: 2, landed: 0, diverged: 2, ran_from: 1,
    });
    expect(byKey.get('null|codex')).toMatchObject({ jobs: 1, ran_from: 0 });
  });

  it('orders cells by jobs descending then the recorded pair with null halves first', () => {
    const cells = foldQueueRerouteOutcomes([
      outcome('A', { ...reroute('claude', 'codex'), lane: 'codex' }),
      outcome('B', { ...reroute(null, 'codex'), lane: 'codex' }),
      outcome('C', { ...reroute('claude', null), lane: 'alpha' }),
      outcome('D', { ...reroute(null, 'alpha'), lane: 'alpha' }),
      outcome('E', { ...reroute(null, 'alpha'), lane: 'alpha' }),
    ]);
    // (null → alpha) leads on jobs; the three single-job cells break
    // on from ('' before 'claude') then to ('' before names).
    expect(cells.map((c) => `${c.queue_reroute_from}|${c.queue_reroute_to}`)).toEqual([
      'null|alpha', 'null|codex', 'claude|null', 'claude|codex',
    ]);
  });

  it('caps the cell list at QUEUE_REROUTE_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: QUEUE_REROUTE_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { ...reroute(`hint-${i}`, `lane-${i}`), lane: `lane-${i}` }));
    // One cell with two jobs outranks every single-job cell.
    outcomes.push(outcome('JX', { ...reroute('big', 'big'), lane: 'big' }));
    outcomes.push(outcome('JY', { ...reroute('big', 'big'), lane: 'big' }));
    const cells = foldQueueRerouteOutcomes(outcomes);
    expect(cells).toHaveLength(QUEUE_REROUTE_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ queue_reroute_from: 'big', queue_reroute_to: 'big', jobs: 2 });
  });
});

describe('router outcomes queue_reroutes block', () => {
  it('reports re-route tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { ...reroute('claude', 'codex'), lane: 'codex', merged: true }),
        outcome('B', { ...reroute('claude', 'codex'), lane: 'codex', merged: false }),
        outcome('C', { ...reroute('claude', 'beta'), lane: 'alpha', merged: null }),
        outcome('D'),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.queue_reroutes).toHaveLength(2);
    const move = report.queue_reroutes.find((c) => c.queue_reroute_to === 'codex')!;
    expect(move).toMatchObject({
      queue_reroute_from: 'claude', jobs: 2, resolved: 2, held: 1, merge_rate: 0.5,
      landed: 2, diverged: 0, ran_from: 0,
    });
    const other = report.queue_reroutes.find((c) => c.queue_reroute_to === 'beta')!;
    expect(other).toMatchObject({ jobs: 1, diverged: 1, ran_from: 0 });
  });

  it('renders one text line per re-route cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', {
          ...reroute('claude', 'codex'),
          lane: 'codex', merged: true, reverted: false, ci_first_pass: true,
          cost_usd: 1.5, wall_s: 600, empty: true,
        }),
        outcome('B', {
          ...reroute('claude', 'codex'),
          lane: 'claude', merged: false, reverted: null, ci_first_pass: false,
          cost_usd: 3, wall_s: 900, empty: false,
        }),
        outcome('C', {
          ...reroute(null, 'beta'),
          lane: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
        }),
        outcome('D'),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('queue_reroute_from='));
    expect(blockLines).toEqual([
      'queue_reroute_from=claude queue_reroute_to=codex jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=0.5 (2 known) cost_usd_mean=2.25 wall_s_mean=750 empty=0.5 (2 known) reasons=expiring_included_quota:2+resource_plan_under_target:2 landed=1 diverged=1 ran_from=1',
      'queue_reroute_from=unknown queue_reroute_to=beta jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=unknown cost_usd_mean=unknown wall_s_mean=unknown empty=unknown reasons=expiring_included_quota:1+resource_plan_under_target:1 landed=0 diverged=0 ran_from=0',
    ]);
    // Re-route lines precede the per-job outcome rows; later blocks
    // may render between them and the rows.
    const afterMoves = lines.slice(lines.indexOf(blockLines[1]!) + 1);
    expect(afterMoves.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line still carries the folded receipt labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('queue_reroute_to=codex');
    expect(lines.find((l) => l.startsWith('A '))).toContain('queue_reroute_from=claude');
    expect(lines.find((l) => l.startsWith('A '))).toContain('queue_reroute_deadline_at=2026-11-01T05:00:00Z');
  });

  it('stays empty when no retained outcome recorded a queue re-route', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A'), outcome('B', { lane: 'beta' })],
    }), 100);
    expect(report.queue_reroutes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('queue_reroute_from='))).toBe(false);
  });

  it('populates the block end-to-end from real jobs and work-market ledgers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-reroute-'));
    roots.push(root);
    const runs = join(root, 'runs');
    const ashlar = join(root, 'ashlr');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    mkdirSync(join(ashlar, 'fleet'), { recursive: true });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // R1 hinted claude, re-routed to codex, ran codex and merged.
      '{"job":"R1","event":"claim","lane":"codex","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"R1","lane":"codex","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // R2 hinted claude, re-routed to codex, ran claude instead and closed.
      '{"job":"R2","event":"claim","lane":"claude","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"R2","lane":"claude","phase":"CLOSED","ts":"2026-11-01T01:10:00Z"}',
      // R3 open work, re-routed to beta, ran beta and merged.
      '{"job":"R3","event":"claim","lane":"beta","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"R3","lane":"beta","phase":"MERGED","ts":"2026-11-01T01:20:00Z","mergedAt":"2026-11-01T02:20:00Z"}',
      // R4 re-routed twice — the newer receipt's pair stands.
      '{"job":"R4","event":"claim","lane":"beta","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"R4","lane":"beta","phase":"MERGED","ts":"2026-11-01T01:30:00Z","mergedAt":"2026-11-01T02:30:00Z"}',
      // R5 the Leader never re-hinted — joins no cell.
      '{"job":"R5","event":"claim","lane":"alpha","ts":"2026-11-01T00:40:00Z"}',
      '{"job":"R5","lane":"alpha","phase":"MERGED","ts":"2026-11-01T01:40:00Z"}',
    ].join('\n'));
    writeFileSync(join(runs, 'metrics', 'work-market.jsonl'), [
      JSON.stringify({
        schema: 'work-market.v1', event: 'queue_reroute', job: 'R1', ts: 1767225600,
        preferred_lane: 'claude', target_lane: 'codex',
        deadline_at: '2026-11-01T05:00:00Z', running: 1, target: 3,
        reason_codes: ['resource_plan_under_target', 'expiring_included_quota'],
      }),
      JSON.stringify({
        schema: 'work-market.v1', event: 'queue_reroute', job: 'R2', ts: 1767225600,
        preferred_lane: 'claude', target_lane: 'codex',
        deadline_at: '2026-11-01T05:00:00Z', running: 1, target: 3,
        reason_codes: ['resource_plan_under_target', 'expiring_included_quota'],
      }),
      JSON.stringify({
        schema: 'work-market.v1', event: 'queue_reroute', job: 'R3', ts: 1767225600,
        preferred_lane: null, target_lane: 'beta',
        deadline_at: '2026-11-01T06:00:00Z', running: 0, target: 2,
        reason_codes: ['resource_plan_under_target', 'expiring_reset_bank'],
      }),
      // R4's older re-route — superseded by the newer one below.
      JSON.stringify({
        schema: 'work-market.v1', event: 'queue_reroute', job: 'R4', ts: 1767225600,
        preferred_lane: 'claude', target_lane: 'codex',
        deadline_at: '2026-11-01T05:00:00Z', running: 1, target: 3,
        reason_codes: ['resource_plan_under_target', 'expiring_included_quota'],
      }),
      JSON.stringify({
        schema: 'work-market.v1', event: 'queue_reroute', job: 'R4', ts: 1767229200,
        preferred_lane: 'codex', target_lane: 'beta',
        deadline_at: '2026-11-01T07:00:00Z', running: 0, target: 2,
        reason_codes: ['resource_plan_under_target', 'expiring_reset_bank'],
      }),
      // Malformed rows never join: a missing target, a garbage
      // from-hint and a wrong event name.
      JSON.stringify({
        schema: 'work-market.v1', event: 'queue_reroute', job: 'R5', ts: 1767225600,
        preferred_lane: 'claude', target_lane: null,
        reason_codes: ['resource_plan_under_target'],
      }),
      JSON.stringify({
        schema: 'work-market.v1', event: 'queue_reroute', job: 'R5', ts: 1767225600,
        preferred_lane: 42, target_lane: 'codex',
        reason_codes: ['resource_plan_under_target'],
      }),
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'R5', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'claude', chosen_lane: 'alpha',
        reason_codes: ['preferred_lane'],
      }),
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: ashlar, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.market_state).toBe('read');
    expect(report.queue_reroutes).toHaveLength(3);
    const byKey = new Map(report.queue_reroutes.map((c) => [`${c.queue_reroute_from}|${c.queue_reroute_to}`, c]));
    expect(byKey.get('claude|codex')).toMatchObject({
      jobs: 2, resolved: 2, held: 1, merge_rate: 0.5,
      landed: 1, diverged: 1, ran_from: 1,
    });
    expect(byKey.get('null|beta')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1, landed: 1,
    });
    // R4's standing receipt is the newer codex → beta move.
    expect(byKey.get('codex|beta')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1, landed: 1,
    });
    expect(byKey.has('claude|codex')).toBe(true);
    // R5 recorded no usable receipt — it joins no cell.
    expect(report.queue_reroutes.reduce((n, c) => n + c.jobs, 0)).toBe(4);
    // The per-job labels carry the folded receipt.
    const r1 = report.outcomes.find((o) => o.job_id === 'R1')!;
    expect(r1.queue_reroute_from).toBe('claude');
    expect(r1.queue_reroute_to).toBe('codex');
    expect(r1.queue_reroute_reasons).toEqual(['resource_plan_under_target', 'expiring_included_quota']);
    expect(r1.queue_reroute_deadline_at).toBe('2026-11-01T05:00:00Z');
    const r4 = report.outcomes.find((o) => o.job_id === 'R4')!;
    expect(r4.queue_reroute_from).toBe('codex');
    expect(r4.queue_reroute_to).toBe('beta');
    const r5 = report.outcomes.find((o) => o.job_id === 'R5')!;
    expect(r5.queue_reroute_from).toBeNull();
    expect(r5.queue_reroute_to).toBeNull();
  });
});
