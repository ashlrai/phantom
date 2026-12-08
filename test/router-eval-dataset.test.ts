/**
 * phm eval dataset — fold live fleet ledgers into a router-eval.v1 dataset.
 *
 * Covers the RouterOutcome -> dataset-line mapping (merged/closed/failed/
 * held/pending honesty rules, arm attribution, unknown-stays-absent) and
 * the CLI seam (deps-injected reads/writes). The end-to-end case runs the
 * real readRouterOutcomes fold over fixture ledgers and round-trips the
 * emitted text through parseRouterEvalDataset — the producer's output must
 * always be a dataset the harness accepts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { cmdEvalDataset } from '../src/cli/eval-dataset.js';
import {
  foldRouterEvalDataset,
  routerEvalDatasetText,
  routerOutcomeToDatasetJob,
} from '../src/core/eval/router-dataset.js';
import { parseRouterEvalDataset } from '../src/core/eval/router-eval.js';
import { readRouterOutcomes, type RouterOutcome, type RouterOutcomeRead } from '../src/core/router/outcomes.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function outcome(over: Partial<RouterOutcome> = {}): RouterOutcome {
  return {
    schema: 'router.outcome.v1', job_id: 'RQ-X', lane: 'alpha', model: null, tier: 'work', work_class: null, repo: null, area: null, batch: null, batch_size: null,
    lane_hint: null, lane_override: null, claimed: false,
    sublane: null, ab: null, arm: null,
    merged: null, reverted: null, ci_first_pass: null, cost_usd: null, pool_pct_used: null, wall_s: null,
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
    red_master_state: 'missing', red_master_truncated: false,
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

describe('routerOutcomeToDatasetJob', () => {
  it('maps a merged job with measured fields', () => {
    const line = routerOutcomeToDatasetJob(outcome({
      job_id: 'RQ-M', repo: 'phantom', tier: 'frontier',
      merged: true, cost_usd: 1.25, tokens_total: 4200, wall_s: 612.4,
      market_lane: 'alpha', market_preferred: 'beta',
    }))!;
    expect(line).toMatchObject({
      v: 1, id: 'RQ-M', outcome: 'merged', chosen: 'alpha',
      repo: 'phantom', tier: 'frontier', pool: 'beta',
      candidates: ['alpha'], costUsd: 1.25, tokens: 4200, wallTimeMs: 612400,
    });
  });

  it('maps explicit close evidence to closed', () => {
    expect(routerOutcomeToDatasetJob(outcome({ merged: false }))!.outcome).toBe('closed');
  });

  it.each([
    ['failure_class', { failure_class: 'rate_limit' }],
    ['nonzero exit_code', { exit_code: 1 }],
    ['failed task_outcome', { task_outcome: 'failed' }],
    ['empty finish', { empty: true, wall_s: 10 }],
    ['failed node verdict', { node_outcome: 'failed' }],
    ['denied publish verdict', { publish_class: 'denied', wall_s: 5 }],
    ['abort publish verdict', { publish_class: 'abort_secret_shape', wall_s: 5 }],
  ] as const)('maps dispatched failure evidence (%s) to failed', (_name, over) => {
    const line = routerOutcomeToDatasetJob(outcome({ ...over, wall_s: 'wall_s' in over ? over.wall_s : 5 }))!;
    expect(line.outcome).toBe('failed');
    expect(line.chosen).toBe('alpha');
  });

  it('maps dispatched work with no terminal verdict to pending', () => {
    const line = routerOutcomeToDatasetJob(outcome({ wall_s: 300, exit_code: 0, empty: false }))!;
    expect(line.outcome).toBe('pending');
  });

  it.each([
    ['no_diff empty_class', { empty_class: 'no_diff' }],
    ['already_done empty_tag', { empty_tag: 'already_done' }],
    ['no_change_needed empty_tag', { empty_tag: 'no_change_needed' }],
    ['standing noop verdict', { noop: true }],
  ] as const)('maps an empty finish carrying a recorded no-op verdict (%s) to pending', (_name, over) => {
    // The same exemptions telemetryFeedOutcome applies on this fold: a
    // clean-exit no_diff, the fleet's no-work-needed tag triage or the
    // DONE-NOOP verdict means the empty finish was a healthy no-op —
    // dispatched work with no failure evidence, never a terminal failed.
    const line = routerOutcomeToDatasetJob(outcome({ empty: true, wall_s: 10, exit_code: 0, ...over }))!;
    expect(line.outcome).toBe('pending');
    expect(line.chosen).toBe('alpha');
  });

  it.each([
    ['error empty_class', { empty_class: 'error' }],
    ['unknown empty_class', { empty_class: 'unknown' }],
    ['unrecorded empty_class', {}],
    ['pool_cap empty_tag', { empty_tag: 'pool_cap' }],
    ['blocked empty_tag', { empty_tag: 'blocked' }],
    ['unknown empty_tag', { empty_tag: 'unknown' }],
  ] as const)('keeps an empty finish without a no-op verdict (%s) failed', (_name, over) => {
    const line = routerOutcomeToDatasetJob(outcome({ empty: true, wall_s: 10, exit_code: 0, ...over }))!;
    expect(line.outcome).toBe('failed');
  });

  it('does not let a no_diff label hide contradictory failure evidence', () => {
    for (const over of [
      { failure_class: 'launch_timeout' },
      { exit_code: 1 },
      { task_outcome: 'failed' },
      { node_outcome: 'failed' },
    ] as const) {
      const line = routerOutcomeToDatasetJob(outcome({ empty: true, empty_class: 'no_diff', wall_s: 10, ...over }))!;
      expect(line.outcome).toBe('failed');
    }
  });

  it('treats a launch-only job (model, no finish) as pending', () => {
    const line = routerOutcomeToDatasetJob(outcome({ model: 'm1' }))!;
    expect(line.outcome).toBe('pending');
  });

  it('treats a recorded claim receipt with no launch or finish as pending', () => {
    // An on-hint solo claim writes no model, no batch/area label and no
    // override pair — claimed is the only surviving dispatch evidence.
    const line = routerOutcomeToDatasetJob(outcome({ claimed: true }))!;
    expect(line.outcome).toBe('pending');
    expect(line.chosen).toBe('alpha');
  });

  it('treats a recorded launch_failed receipt as dispatch evidence', () => {
    // dispatchd writes launch_failed only for a job whose .dispatched
    // marker exists, so the receipt proves the claim even when the claim
    // row itself aged out of the retained window. A retry action is
    // transient backoff — the job is still in flight, so pending.
    const line = routerOutcomeToDatasetJob(outcome({
      claimed: false,
      launch_fail_reason: 'launch_timeout', launch_fail_class: 'retryable',
      launch_fail_action: 'retry', launch_fail_attempt: 2,
    }))!;
    expect(line.outcome).toBe('pending');
    expect(line.chosen).toBe('alpha');
  });

  it('maps a give_up launch_failed receipt to failed through failure_class', () => {
    // The same row mints failure_class when its action is give_up, so the
    // job reads failed — the bounded retry budget is spent.
    const line = routerOutcomeToDatasetJob(outcome({
      launch_fail_reason: 'authentication', launch_fail_class: 'permanent',
      launch_fail_action: 'give_up', launch_fail_attempt: 3,
      failure_class: 'authentication',
    }))!;
    expect(line.outcome).toBe('failed');
  });

  it('keeps a job held when no launch_failed receipt recorded a reason', () => {
    // The fold only records the launch_fail quad on a bounded `reason`;
    // a job whose retained rows carry none of it stays held.
    const line = routerOutcomeToDatasetJob(outcome({ lane: 'alpha' }))!;
    expect(line.outcome).toBe('held');
    expect(line.chosen).toBeNull();
  });

  it('treats a publish verdict alone as dispatch evidence', () => {
    // Reaching publish proves the job was dispatched and finished even
    // when every other stamp aged out — a `pr` verdict with no merge
    // evidence stays pending, not held.
    const line = routerOutcomeToDatasetJob(outcome({ publish_class: 'pr' }))!;
    expect(line.outcome).toBe('pending');
    expect(line.chosen).toBe('alpha');
  });

  it.each([
    ['pr', { publish_class: 'pr' }],
    ['archived', { publish_class: 'archived' }],
    ['empty', { publish_class: 'empty' }],
    ['unknown', { publish_class: 'unknown' }],
  ] as const)('does not count a %s publish verdict as failure', (_name, over) => {
    // Non-refusal publish verdicts are success or non-failure outcomes —
    // never a terminal failed classification.
    const line = routerOutcomeToDatasetJob(outcome({ ...over, wall_s: 5 }))!;
    expect(line.outcome).toBe('pending');
  });

  it('keeps a job with no claim receipt held even when lane evidence names an arm', () => {
    const line = routerOutcomeToDatasetJob(outcome({ lane: 'alpha', market_lane: 'beta' }))!;
    expect(line.outcome).toBe('held');
    expect(line.chosen).toBeNull();
  });

  it('maps a job with no dispatch evidence to held with chosen=null', () => {
    const line = routerOutcomeToDatasetJob(outcome({ lane: 'alpha', tier: 'work', repo: 'phantom', skipped: true }))!;
    expect(line.outcome).toBe('held');
    expect(line.chosen).toBeNull();
    expect(line.candidates).toEqual(['alpha']);
  });

  it('drops a dispatched verdict that names no arm', () => {
    expect(routerOutcomeToDatasetJob(outcome({ lane: null, market_lane: null, wall_s: 10 }))).toBeNull();
  });

  it('falls back to the market lane for chosen and dedupes candidates', () => {
    const line = routerOutcomeToDatasetJob(outcome({
      lane: null, market_lane: 'beta', merged: true,
    }))!;
    expect(line.chosen).toBe('beta');
    expect(line.candidates).toEqual(['beta']);
  });

  it('prefers market_preferred for pool and lane_hint as fallback', () => {
    expect(routerOutcomeToDatasetJob(outcome({ merged: true, market_preferred: 'beta', lane_hint: 'gamma' }))!.pool).toBe('beta');
    expect(routerOutcomeToDatasetJob(outcome({ merged: true, lane_hint: 'gamma' }))!.pool).toBe('gamma');
    expect(routerOutcomeToDatasetJob(outcome({ merged: true }))!.pool).toBeUndefined();
  });

  it('keeps unknown measures absent — never zero', () => {
    const line = routerOutcomeToDatasetJob(outcome({ merged: true }))!;
    expect('costUsd' in line).toBe(false);
    expect('tokens' in line).toBe(false);
    expect('wallTimeMs' in line).toBe(false);
  });

  it('carries the market-recorded work_class and leaves it absent when unjoined', () => {
    const withClass = routerOutcomeToDatasetJob(outcome({ merged: true, work_class: 'repair' }))!;
    expect(withClass.work_class).toBe('repair');
    const without = routerOutcomeToDatasetJob(outcome({ merged: true }))!;
    expect('work_class' in without).toBe(false);
  });

  it('drops measures outside the dataset shape rather than emit an unreadable line', () => {
    const line = routerOutcomeToDatasetJob(outcome({ merged: true, cost_usd: -1, tokens_total: 1.5, wall_s: Number.NaN }))!;
    expect('costUsd' in line).toBe(false);
    expect('tokens' in line).toBe(false);
    expect('wallTimeMs' in line).toBe(false);
  });
});

describe('foldRouterEvalDataset', () => {
  it('sorts lines by job_id and counts outcomes', () => {
    const computation = foldRouterEvalDataset([
      outcome({ job_id: 'RQ-B', merged: true }),
      outcome({ job_id: 'RQ-A', wall_s: 5 }),
      outcome({ job_id: 'RQ-C' }),
      outcome({ job_id: 'RQ-D', lane: null, market_lane: null, merged: true }),
    ]);
    expect(computation.jobs.map((j) => j.id)).toEqual(['RQ-A', 'RQ-B', 'RQ-C']);
    expect(computation.counts).toEqual({ merged: 1, closed: 0, failed: 0, held: 1, pending: 1 });
    expect(computation.unattributed).toBe(1);
  });

  it('emits text that parseRouterEvalDataset accepts', () => {
    const computation = foldRouterEvalDataset([
      outcome({ job_id: 'RQ-1', merged: true, cost_usd: 2, tokens_total: 100, wall_s: 60 }),
      outcome({ job_id: 'RQ-2' }),
      outcome({ job_id: 'RQ-3', lane: null, market_lane: null, wall_s: 9 }),
    ]);
    const ds = parseRouterEvalDataset(routerEvalDatasetText(computation, new Date('2026-11-02T00:00:00Z')));
    expect(ds.meta.id).toBe('fleet-router-eval-2026-11-02');
    expect(ds.jobs).toHaveLength(2);
    expect(ds.jobs.map((j) => j.outcome)).toEqual(['merged', 'held']);
  });

  it('round-trips a held job no lane evidence names — empty candidates is a valid record', () => {
    const computation = foldRouterEvalDataset([
      outcome({ job_id: 'RQ-H', lane: null, market_lane: null }),
    ]);
    const line = computation.jobs[0]!;
    expect(line.outcome).toBe('held');
    expect(line.chosen).toBeNull();
    expect(line.candidates).toEqual([]);
    const ds = parseRouterEvalDataset(routerEvalDatasetText(computation, new Date('2026-11-02T00:00:00Z')));
    expect(ds.jobs).toHaveLength(1);
    expect(ds.jobs[0]!.candidates).toEqual([]);
  });
});

describe('cmdEvalDataset', () => {
  function harness(result: RouterOutcomeRead | Error) {
    const written: Record<string, string> = {};
    const stdout: string[] = [];
    const stderr: string[] = [];
    const run = (args: string[]) => cmdEvalDataset(args, {
      readOutcomes: async () => {
        if (result instanceof Error) throw result;
        return result;
      },
      writeFile: (path, text) => { written[path] = text; },
      out: (t) => stdout.push(t),
      err: (t) => stderr.push(t),
      now: () => new Date('2026-11-02T00:00:00Z'),
    });
    return { run, written, stdout, stderr };
  }

  it('--out writes the dataset and prints a summary line', async () => {
    const { run, written, stdout } = harness(read({
      outcomes: [outcome({ job_id: 'RQ-1', merged: true }), outcome({ job_id: 'RQ-2' })],
    }));
    expect(await run(['--out', '/tmp/ds.jsonl'])).toBe(0);
    const ds = parseRouterEvalDataset(written['/tmp/ds.jsonl']!);
    expect(ds.jobs.map((j) => j.outcome)).toEqual(['merged', 'held']);
    expect(stdout.join('\n')).toContain('wrote 2 job lines');
  });

  it('prints the dataset to stdout without --out', async () => {
    const { run, stdout } = harness(read({ outcomes: [outcome({ job_id: 'RQ-1', merged: true })] }));
    expect(await run([])).toBe(0);
    const ds = parseRouterEvalDataset(stdout.join('\n'));
    expect(ds.jobs).toHaveLength(1);
  });

  it('--json prints the fold summary with source states', async () => {
    const { run, stdout } = harness(read({
      truncated: true,
      red_master_state: 'unreadable',
      job_cost_state: 'read', job_cost_truncated: true,
      outcomes: [outcome({ job_id: 'RQ-1', merged: true, wall_s: 5 })],
    }));
    expect(await run(['--json'])).toBe(0);
    const summary = JSON.parse(stdout.join('\n')) as Record<string, unknown>;
    expect(summary).toMatchObject({
      schema: 'phm.eval-dataset.v1', jobs: 1, unattributed: 0,
      counts: { merged: 1, closed: 0, failed: 0, held: 0, pending: 0 },
    });
    const sources = summary['sources'] as Record<string, unknown>;
    expect(sources['jobs']).toMatchObject({ state: 'read', truncated: true });
    expect(sources['launchCost']).toMatchObject({ state: 'missing', truncated: false });
    expect(sources['reward']).toMatchObject({ state: 'missing', truncated: false });
    // Every side ledger the fold joins reports its read state; tail reads
    // also carry the truncated flag, whole-file sources report bare state.
    for (const key of ['spend', 'market', 'emptyTags', 'mergeEvents',
      'crossReview', 'reviewSignal'] as const) {
      expect(sources[key]).toMatchObject({ state: 'missing', truncated: false });
    }
    // Degraded joins surface verbatim — a cut or unreadable ledger is
    // visible in the summary, never silently folded.
    expect(sources['redMaster']).toMatchObject({ state: 'unreadable', truncated: false });
    expect(sources['jobCost']).toMatchObject({ state: 'read', truncated: true });
    for (const key of ['eval', 'revertLedger', 'authority'] as const) {
      expect(sources[key]).toBe('missing');
    }
  });

  it('refuses when the jobs ledger was not read', async () => {
    const { run, stderr } = harness(read({ state: 'missing', outcomes: [] }));
    expect(await run([])).toBe(1);
    expect(stderr.join('\n')).toContain('jobs ledger missing');
  });

  it('reports a read failure without echoing paths', async () => {
    const { run, stderr } = harness(new Error('boom'));
    expect(await run([])).toBe(1);
    expect(stderr.join('\n')).toContain('could not read the fleet outcome ledgers');
  });

  it('rejects unknown arguments and repeated flags', async () => {
    const { run, stderr } = harness(read());
    expect(await run(['--bogus'])).toBe(2);
    expect(await run(['--out'])).toBe(2);
    expect(stderr.join('\n')).toContain('unknown argument');
  });
});

describe('end-to-end ledger fold', () => {
  it('turns fixture jobs/work-market ledgers into a parseable dataset', async () => {
    const root = mkdtempSync(join(tmpdir(), 'eval-dataset-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'));
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // RQ-MERGED: full lifecycle through a MERGED outcome.
      JSON.stringify({ event: 'enqueue', job: 'RQ-MERGED', repo: 'phantom', lane: 'alpha', tier: 'work', ts: '2026-11-01T00:00:00Z' }),
      JSON.stringify({ event: 'claim', job: 'RQ-MERGED', repo: 'phantom', lane: 'alpha', tier: 'work', ts: '2026-11-01T00:01:00Z' }),
      JSON.stringify({ event: 'launch', job: 'RQ-MERGED', repo: 'phantom', lane: 'alpha', tier: 'work', model: 'm1', ts: '2026-11-01T00:01:30Z' }),
      JSON.stringify({ event: 'finish', job: 'RQ-MERGED', lane: 'alpha', wall_s: 600, exit_code: 0, empty: false, tokens_total: 4200, cost_usd: 0.5, ts: '2026-11-01T00:11:30Z' }),
      JSON.stringify({ event: 'outcome', state: 'MERGED', job: 'RQ-MERGED', url: 'https://github.com/o/r/pull/1', mergedAt: '2026-11-01T01:00:00Z', ts: '2026-11-01T01:00:00Z' }),
      // RQ-CLOSED: explicit close evidence.
      JSON.stringify({ event: 'launch', job: 'RQ-CLOSED', repo: 'phantom', lane: 'beta', tier: 'mid', model: 'm2', ts: '2026-11-01T00:02:00Z' }),
      JSON.stringify({ event: 'outcome', state: 'CLOSED', job: 'RQ-CLOSED', url: 'https://github.com/o/r/pull/2', ts: '2026-11-01T02:00:00Z' }),
      // RQ-FAILED: nonzero exit, no outcome row.
      JSON.stringify({ event: 'launch', job: 'RQ-FAILED', repo: 'site', lane: 'alpha', tier: 'fast', model: 'm1', ts: '2026-11-01T00:03:00Z' }),
      JSON.stringify({ event: 'finish', job: 'RQ-FAILED', lane: 'alpha', wall_s: 45, exit_code: 1, ts: '2026-11-01T00:03:45Z' }),
      // RQ-EMPTY: clean exit but empty finish — a failed attempt.
      JSON.stringify({ event: 'launch', job: 'RQ-EMPTY', repo: 'site', lane: 'beta', tier: 'fast', model: 'm2', ts: '2026-11-01T00:04:00Z' }),
      JSON.stringify({ event: 'finish', job: 'RQ-EMPTY', lane: 'beta', wall_s: 30, exit_code: 0, empty: true, ts: '2026-11-01T00:04:30Z' }),
      // RQ-NOOP: empty finish the producer classified no_diff — a healthy
      // no-op, dispatched work with no failure evidence, never 'failed'.
      JSON.stringify({ event: 'launch', job: 'RQ-NOOP', repo: 'phantom', lane: 'alpha', tier: 'work', model: 'm1', ts: '2026-11-01T00:04:45Z' }),
      JSON.stringify({ event: 'finish', job: 'RQ-NOOP', lane: 'alpha', wall_s: 20, exit_code: 0, empty: true, empty_class: 'no_diff', ts: '2026-11-01T00:05:05Z' }),
      // RQ-PENDING: launched and finished clean, no terminal verdict yet.
      JSON.stringify({ event: 'launch', job: 'RQ-PENDING', repo: 'phantom', lane: 'alpha', tier: 'work', model: 'm1', ts: '2026-11-01T00:05:00Z' }),
      JSON.stringify({ event: 'finish', job: 'RQ-PENDING', lane: 'alpha', wall_s: 120, exit_code: 0, empty: false, ts: '2026-11-01T00:07:00Z' }),
      // RQ-HELD: enqueued, never claimed.
      JSON.stringify({ event: 'enqueue', job: 'RQ-HELD', repo: 'site', lane: 'gamma', tier: 'fast', ts: '2026-11-01T00:06:00Z' }),
      // RQ-CLAIMED: solo claim receipt only — on-hint (no override pair),
      // no enqueue in the window, no launch/finish/model yet. claimed is
      // the sole surviving dispatch evidence.
      JSON.stringify({ event: 'claim', job: 'RQ-CLAIMED', repo: 'phantom', lane: 'alpha', tier: 'work', ts: '2026-11-01T00:06:10Z' }),
      // RQ-BATCHED: batch_claim receipt only — member claimed into a
      // session, model unrecorded, no task_outcome/finish yet.
      JSON.stringify({ event: 'batch_claim', job: 'RQ-BATCHED', batch: 'RQ-BATCH-TEST-1', repo: 'phantom', lane: 'claude', tier: 'work', area: 'src/core/improve', ts: '2026-11-01T00:06:20Z' }),
      // RQ-SKIP: skip-gate decline, never launched.
      JSON.stringify({ event: 'enqueue', job: 'RQ-SKIP', repo: 'site', lane: 'alpha', tier: 'work', ts: '2026-11-01T00:06:30Z' }),
      JSON.stringify({ event: 'skipped_empty', job: 'RQ-SKIP', repo: 'site', lane: 'alpha', reason: 'no_diff_expected', ts: '2026-11-01T00:06:45Z' }),
      // RQ-LAUNCHFAIL: claimed and dispatched, then the launch attempt
      // died retryable — no claim row survives in the window, so the
      // launch_failed receipt is the only dispatch evidence.
      JSON.stringify({ event: 'launch_failed', job: 'RQ-LAUNCHFAIL', repo: 'phantom', lane: 'alpha', tier: 'work', reason: 'launch_timeout', class: 'retryable', action: 'retry', attempt: 1, ts: '2026-11-01T00:07:00Z' }),
      // RQ-LAUNCHGAVEUP: launch budget spent — the give_up row mints
      // failure_class, so the job reads failed, not pending.
      JSON.stringify({ event: 'launch_failed', job: 'RQ-LAUNCHGAVEUP', repo: 'site', lane: 'beta', tier: 'mid', reason: 'authentication', class: 'permanent', action: 'give_up', attempt: 3, ts: '2026-11-01T00:07:30Z' }),
      '',
    ].join('\n'));
    writeFileSync(join(root, 'metrics', 'work-market.jsonl'), [
      JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job: 'RQ-MERGED', chosen_lane: 'alpha', preferred_lane: 'beta', work_class: 'repair', reason_codes: ['preferred_lane'], ts: Date.parse('2026-11-01T00:01:00Z') / 1000 }),
      '',
    ].join('\n'));

    const readResult = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    expect(readResult.state).toBe('read');

    const stdout: string[] = [];
    const code = await cmdEvalDataset([], {
      readOutcomes: async () => readResult,
      out: (t) => stdout.push(t),
      err: (t) => stdout.push(`ERR ${t}`),
      now: () => new Date('2026-11-02T00:00:00Z'),
    });
    expect(code).toBe(0);

    const ds = parseRouterEvalDataset(stdout.join('\n'));
    const byId = new Map(ds.jobs.map((j) => [j.id, j]));
    expect(byId.get('RQ-MERGED')).toMatchObject({ outcome: 'merged', chosen: 'alpha', pool: 'beta', repo: 'phantom', tier: 'work', work_class: 'repair', costUsd: 0.5, tokens: 4200, wallTimeMs: 600000 });
    // Jobs the market never classified keep work_class absent, never a guess.
    expect(byId.get('RQ-CLOSED')!.work_class).toBeUndefined();
    expect(byId.get('RQ-CLOSED')).toMatchObject({ outcome: 'closed', chosen: 'beta' });
    expect(byId.get('RQ-FAILED')).toMatchObject({ outcome: 'failed', chosen: 'alpha' });
    expect(byId.get('RQ-EMPTY')).toMatchObject({ outcome: 'failed', chosen: 'beta' });
    expect(byId.get('RQ-NOOP')).toMatchObject({ outcome: 'pending', chosen: 'alpha' });
    expect(byId.get('RQ-PENDING')).toMatchObject({ outcome: 'pending', chosen: 'alpha' });
    expect(byId.get('RQ-HELD')).toMatchObject({ outcome: 'held', chosen: null });
    expect(byId.get('RQ-CLAIMED')).toMatchObject({ outcome: 'pending', chosen: 'alpha' });
    expect(byId.get('RQ-BATCHED')).toMatchObject({ outcome: 'pending', chosen: 'claude' });
    expect(byId.get('RQ-SKIP')).toMatchObject({ outcome: 'held', chosen: null });
    expect(byId.get('RQ-LAUNCHFAIL')).toMatchObject({ outcome: 'pending', chosen: 'alpha' });
    expect(byId.get('RQ-LAUNCHGAVEUP')).toMatchObject({ outcome: 'failed', chosen: 'beta' });
    // Every emitted line is a dataset job the harness accepts — already proven
    // by the parse above; spot-check the honesty fields stayed absent.
    expect(byId.get('RQ-PENDING')!.costUsd).toBeUndefined();
  });
});
