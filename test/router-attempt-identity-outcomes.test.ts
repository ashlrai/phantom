import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  ATTEMPT_IDENTITY_OUTCOMES_MAX_CELLS,
  foldAttemptIdentityOutcomes,
} from '../src/core/router/attempt-identity-outcomes.js';
import {
  readRouterOutcomes,
  type RouterOutcome,
  type RouterOutcomeRead,
} from '../src/core/router/outcomes.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Bounded hex digests in the shapes the outcome fold admits: 64-char
// sha256 for task/prompt/rebase hashes, 40-char git object id for base.
const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const H3 = 'c'.repeat(64);
const H4 = 'd'.repeat(64);
const H5 = 'e'.repeat(64);
const B1 = '1'.repeat(40);
const B2 = '2'.repeat(40);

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

describe('foldAttemptIdentityOutcomes', () => {
  it('returns no cells for an empty set or identities carried by a single outcome', () => {
    expect(foldAttemptIdentityOutcomes([])).toEqual([]);
    expect(foldAttemptIdentityOutcomes([
      outcome('A', { task_hash: H1, prompt_hash: H2, base_sha: B1, rebase_hash: H3 }),
      outcome('B', { task_hash: H4 }),
      outcome('C', { prompt_hash: H5 }),
      outcome('D', {}),
    ])).toEqual([]);
  });

  it('tallies a repeated task identity across its member outcomes', () => {
    const cells = foldAttemptIdentityOutcomes([
      // J1 and J2 carry the same task_hash — a recut or re-route of
      // one normalized task text; J3's distinct hash stays singleton.
      outcome('J1', {
        task_hash: H1, prompt_hash: H2, base_sha: B1, lane: 'claude',
        merged: true, cost_usd: 2, wall_s: 100, ci_first_pass: true, empty: false,
      }),
      outcome('J2', {
        task_hash: H1, prompt_hash: H3, base_sha: B2, lane: 'devin',
        merged: true, reverted: true, cost_usd: 4, wall_s: 300, ci_first_pass: false, empty: true,
        deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'J1',
      }),
      outcome('J3', { task_hash: H4, merged: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      kind: 'task', identity: H1, members: 2,
      lanes: ['claude', 'devin'], bases: 2,
      resolved: 2, held: 1, reverted: 1, merge_rate: 0.5,
      // held and reverted are two distinct realized verdict classes.
      verdicts: 2,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 3,
      wall_known: 2, wall_s_mean: 200,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      // J2's standing keep-queued hold is orthogonal to its reverted merge.
      deferred: 1, noop: 0, skipped: 0,
    });
  });

  it('counts converged verdicts when every resolved member landed the same verdict', () => {
    const cells = foldAttemptIdentityOutcomes([
      outcome('J1', { task_hash: H1, merged: true }),
      outcome('J2', { task_hash: H1, merged: true }),
      outcome('J3', { task_hash: H1, merged: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      members: 3, resolved: 2, held: 2, reverted: 0, merge_rate: 1, verdicts: 1,
    });
  });

  it('keeps merge_rate and verdicts honest when no member resolved', () => {
    const cells = foldAttemptIdentityOutcomes([
      outcome('J1', { task_hash: H1, merged: null, lane: null, base_sha: null }),
      outcome('J2', { task_hash: H1, merged: null, lane: null, base_sha: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      members: 2, lanes: [], bases: 0,
      resolved: 0, held: 0, reverted: 0, merge_rate: null, verdicts: 0,
      ci_first_pass_known: 2, ci_first_pass_rate: 1,
      cost_known: 2, wall_known: 2,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('counts closed-unmerged members as a third verdict class', () => {
    const cells = foldAttemptIdentityOutcomes([
      outcome('J1', { task_hash: H1, merged: true }),
      outcome('J2', { task_hash: H1, merged: false }),
      outcome('J3', { task_hash: H1, merged: true, reverted: true }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      members: 3, resolved: 3, held: 1, reverted: 1, merge_rate: round(1 / 3), verdicts: 3,
    });
  });

  it('joins prompt and rebase identities as their own kinds and counts dedupe catches', () => {
    const cells = foldAttemptIdentityOutcomes([
      outcome('J1', { prompt_hash: H1, merged: true }),
      outcome('J2', { prompt_hash: H1, merged: false, skipped: true, skip_reason: 'task_empty_repeat_24h' }),
      outcome('R1', { rebase_hash: H2, merged: true, lane: 'alpha' }),
      outcome('R2', { rebase_hash: H2, merged: null, lane: 'beta', noop: true, noop_reason: 'recut-already-merged' }),
      outcome('R3', { rebase_hash: H2, merged: true, lane: 'alpha' }),
      // The same digest string under a different kind is a different cell.
      outcome('J4', { task_hash: H2, merged: true }),
      outcome('J5', { task_hash: H2, merged: true }),
    ]);
    expect(cells.map((c) => `${c.kind}:${c.identity.slice(0, 1)}`)).toEqual([
      'rebase:b', 'prompt:a', 'task:b',
    ]);
    const prompt = cells.find((c) => c.kind === 'prompt')!;
    expect(prompt).toMatchObject({
      identity: H1, members: 2, resolved: 2, held: 1, reverted: 0,
      merge_rate: 0.5, verdicts: 2, skipped: 1, deferred: 0, noop: 0,
    });
    const rebase = cells.find((c) => c.kind === 'rebase')!;
    expect(rebase).toMatchObject({
      identity: H2, members: 3, lanes: ['alpha', 'beta'],
      resolved: 2, held: 2, reverted: 0, merge_rate: 1, verdicts: 1,
      noop: 1, deferred: 0, skipped: 0,
    });
    const task = cells.find((c) => c.kind === 'task')!;
    expect(task).toMatchObject({ identity: H2, members: 2, verdicts: 1 });
  });

  it('lets one outcome join one cell per non-null identity field', () => {
    const cells = foldAttemptIdentityOutcomes([
      outcome('J1', { task_hash: H1, prompt_hash: H2, rebase_hash: H3, merged: true }),
      outcome('J2', { task_hash: H1, merged: true }),
      outcome('J3', { prompt_hash: H2, merged: true }),
      outcome('J4', { rebase_hash: H3, merged: true }),
    ]);
    expect(cells).toHaveLength(3);
    expect(cells.map((c) => c.kind).sort()).toEqual(['prompt', 'rebase', 'task']);
  });

  it('orders cells by members then kind then identity and caps the list', () => {
    const outcomes: RouterOutcome[] = [];
    // One 4-member task identity.
    for (let i = 0; i < 4; i++) outcomes.push(outcome(`T${i}`, { task_hash: H1 }));
    // ATTEMPT_IDENTITY_OUTCOMES_MAX_CELLS two-member identities.
    for (let i = 0; i < ATTEMPT_IDENTITY_OUTCOMES_MAX_CELLS + 5; i++) {
      const h = i.toString(16).padStart(64, '0');
      outcomes.push(outcome(`P${i}a`, { prompt_hash: h }));
      outcomes.push(outcome(`P${i}b`, { prompt_hash: h }));
    }
    const cells = foldAttemptIdentityOutcomes(outcomes);
    expect(cells).toHaveLength(ATTEMPT_IDENTITY_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ kind: 'task', identity: H1, members: 4 });
    // Every kept two-member cell is a prompt cell; ordering inside is
    // deterministic by identity.
    const identities = cells.slice(1).map((c) => c.identity);
    expect(identities).toEqual([...identities].sort());
  });
});

function round(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

describe('router outcomes attempt_identities block', () => {
  it('reports identity repeats folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('J1', { task_hash: H1, merged: true }),
        outcome('J2', { task_hash: H1, merged: false }),
        outcome('J3', { task_hash: H2, merged: true }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.attempt_identities).toHaveLength(1);
    expect(report.attempt_identities[0]).toMatchObject({
      kind: 'task', identity: H1, members: 2,
      resolved: 2, held: 1, reverted: 0, merge_rate: 0.5, verdicts: 2,
    });
  });

  it('renders one text line per identity before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('J1', { task_hash: H1, lane: 'claude', merged: true, deferred: null }),
        outcome('J2', { task_hash: H1, lane: 'devin', merged: true, reverted: true, noop: true, noop_reason: 'recut-already-merged' }),
        outcome('J3', { task_hash: H2, merged: true }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const identityLines = lines.filter((l) => l.startsWith('identity_kind='));
    expect(identityLines).toEqual([
      `identity_kind=task identity=${H1} members=2 lanes=[claude,devin] bases=0 resolved=2 held=1 reverted=1 verdicts=2 merge_rate=0.5 ci_first_pass_known=2 ci_first_pass_rate=1 cost_known=2 cost_usd_mean=1.5 wall_known=2 wall_s_mean=600 empty_known=0 empty=0 empty_rate=unknown deferred=0 noop=1 skipped=0`,
    ]);
    // Identity lines precede the per-job outcome rows.
    const afterIdentities = lines.slice(lines.indexOf(identityLines[0]!) + 1);
    expect(afterIdentities.some((l) => l.includes('merged='))).toBe(true);
  });

  it('stays empty when no recorded identity value repeated', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('J1', { task_hash: H1 }),
        outcome('J2', { task_hash: H2, prompt_hash: H3 }),
        outcome('J3', {}),
      ],
    }), 100);
    expect(report.attempt_identities).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('identity_kind='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-identities-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // J1 and J2 are a recut pair: same normalized task text under
      // two job ids — J1's claim recorded the identity, J2's claim
      // recorded the same task_hash on a different lane and base.
      '{"job":"J1","event":"claim","lane":"claude","repo":"phantom","task_hash":"' + H1 + '","prompt_hash":"' + H2 + '","base_sha":"' + B1 + '","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","lane":"claude","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z"}',
      '{"job":"J2","event":"claim","lane":"devin","repo":"phantom","task_hash":"' + H1 + '","prompt_hash":"' + H3 + '","base_sha":"' + B2 + '","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"J2","lane":"devin","phase":"CLOSED","ts":"2026-11-01T03:00:00Z"}',
      // J3 and J4 share a rebase request identity — two recuts of one
      // RQ-DRAIN-PHX-REB request; J4's hold is a dedupe catch.
      '{"job":"R1","event":"claim","lane":"claude","repo":"phantom","rebase_hash":"' + H4 + '","ts":"2026-11-01T01:00:00Z"}',
      '{"job":"R1","lane":"claude","phase":"MERGED","ts":"2026-11-01T02:00:00Z","mergedAt":"2026-11-01T02:30:00Z"}',
      '{"job":"R2","event":"claim","lane":"claude","repo":"phantom","rebase_hash":"' + H4 + '","ts":"2026-11-01T02:15:00Z"}',
      '{"job":"R2","event":"dispatch_deferred","repo":"phantom","reason":"recut-in-flight","repeatOf":"R1","ts":"2026-11-01T02:45:00Z"}',
      // J5's identity never repeats — no cell.
      '{"job":"J5","event":"claim","lane":"claude","repo":"phantom","task_hash":"' + H5 + '","ts":"2026-11-01T04:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.attempt_identities).toHaveLength(2);
    const task = report.attempt_identities.find((c) => c.kind === 'task')!;
    // J1 held, J2 closed unmerged — the repeat cohort diverged.
    expect(task).toMatchObject({
      identity: H1, members: 2, lanes: ['claude', 'devin'], bases: 2,
      resolved: 2, held: 1, reverted: 0, merge_rate: 0.5, verdicts: 2,
    });
    const rebase = report.attempt_identities.find((c) => c.kind === 'rebase')!;
    // R1 merged; R2's standing verdict is the keep-queued hold — a
    // dedupe catch counted beside its unresolved merge verdict.
    expect(rebase).toMatchObject({
      identity: H4, members: 2, resolved: 1, held: 1, merge_rate: 1,
      verdicts: 1, deferred: 1,
    });
  });
});
