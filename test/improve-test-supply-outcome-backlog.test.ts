import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldTestSupplyOutcomes,
  isTestSupplyJobId,
  testSupplyDeliveryBucket,
  testSupplyOutcomeBacklogItems,
  testSupplyOutcomeBarCrossed,
  TEST_SUPPLY_OUTCOME_MAX_EXAMPLES,
  type TestSupplyOutcomeBacklogOptions,
} from '../src/core/improve/test-supply-outcome-backlog.js';
import type { RouterOutcome } from '../src/core/router/outcomes.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/**
 * A jobs.jsonl row in the shape dispatchd's metric() writes: claim records
 * the launch, finish carries the recorded empty/failure_class verdicts,
 * and phase MERGED/CLOSED the standing merge verdict (reverted:true marks
 * a merge the fleet later undid). RQ-TESTSUPPLY-* ids are the minted
 * supply shape planTestSupply emits.
 */
const claim = (job: string): string =>
  J({ event: 'claim', job, repo: 'phantom', lane: 'codex', tier: 'work', pool: 'codex-personal', model: 'synthetic-model' });
const finish = (job: string, over: Record<string, unknown> = {}): string =>
  J({ event: 'finish', job, lane: 'codex', wall_s: 300, exit_code: 0, empty: false, diff_files: 2, diff_lines: 60, ...over });
const merged = (job: string, over: Record<string, unknown> = {}): string =>
  J({ job, phase: 'MERGED', lane: 'codex', model: 'synthetic-model', tier: 'work', ...over });

const TS = (n: number): string => `RQ-TESTSUPPLY-${n.toString(16).toUpperCase().padStart(16, '0')}`;

/** One RouterOutcome literal in the fold's own shape for pure-fold tests. */
function outcome(job_id: string, over: Partial<RouterOutcome> = {}): RouterOutcome {
  return {
    schema: 'router.outcome.v1', job_id, lane: 'codex', model: 'synthetic-model', tier: 'work', work_class: null, repo: null, area: null, batch: null, batch_size: null,
    lane_hint: null, lane_override: null,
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
    merge_queue: null, cross_review: null, review_load: null, red_master: null,
    launch_cost_status: null, launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null,
    modeled_cost_usd: null,
    task_hash: null, prompt_hash: null, base_sha: null, rebase_hash: null,
    publish_class: null, publish_inferred: null,
    passk: null,
    ...over,
  } as RouterOutcome;
}

describe('isTestSupplyJobId / testSupplyDeliveryBucket', () => {
  it('matches only the minted RQ-TESTSUPPLY- id shape', () => {
    expect(isTestSupplyJobId(TS(1))).toBe(true);
    expect(isTestSupplyJobId('RQ-TESTSUPPLY-ABCDEF0123456789-G2')).toBe(true);
    expect(isTestSupplyJobId('RQ-TESTSUPPLY-')).toBe(false);
    expect(isTestSupplyJobId('RQ-TESTSUPPLY-x')).toBe(false); // lowercase suffix
    expect(isTestSupplyJobId('RQ-TESTSUPPLY-ABC DEF')).toBe(false);
    expect(isTestSupplyJobId('RQ-BATCH-PHANTOM-TST-9')).toBe(false);
    expect(isTestSupplyJobId('RQ-DVL-RSI-1797116935')).toBe(false);
  });

  it('buckets delivery verdicts with recorded-evidence priority', () => {
    // Non-supply jobs join nothing.
    expect(testSupplyDeliveryBucket(outcome('RQ-OTHER-1', { merged: true }))).toBeNull();
    // reverted is the recorded end state, outranking every other signal.
    expect(testSupplyDeliveryBucket(outcome(TS(1), { reverted: true, merged: true, red_master: { detected_at: 'x', culprit_sha: null, fix_pr: null, fixed_at: null, minutes_to_fix: null } }))).toBe('reverted');
    // A recorded red-master culprit is adverse even on a held merge.
    const culprit = { detected_at: '2026-01-02T03:04:05.000Z', culprit_sha: 'a'.repeat(40), fix_pr: null, fixed_at: null, minutes_to_fix: null };
    expect(testSupplyDeliveryBucket(outcome(TS(2), { merged: true, red_master: culprit }))).toBe('broke_master');
    expect(testSupplyDeliveryBucket(outcome(TS(3), { red_master: culprit }))).toBe('broke_master');
    // held resolves before attempt-level failure signals — a recovered job delivered.
    expect(testSupplyDeliveryBucket(outcome(TS(4), { merged: true, failure_class: 'spawn_error' }))).toBe('held');
    expect(testSupplyDeliveryBucket(outcome(TS(5), { merged: true, task_outcome: 'failed' }))).toBe('held');
    // Unmerged recorded failures are adverse; stronger evidence outranks the ambiguous close.
    expect(testSupplyDeliveryBucket(outcome(TS(6), { task_outcome: 'failed' }))).toBe('task_failed');
    expect(testSupplyDeliveryBucket(outcome(TS(7), { failure_class: 'spawn_error', merged: null }))).toBe('failure_class');
    expect(testSupplyDeliveryBucket(outcome(TS(8), { failure_class: 'spawn_error', merged: false }))).toBe('failure_class');
    expect(testSupplyDeliveryBucket(outcome(TS(9), { empty: true, empty_class: 'no_diff' }))).toBe('empty');
    expect(testSupplyDeliveryBucket(outcome(TS(10), { empty: true, merged: false }))).toBe('empty');
    // closed_unmerged is the ambiguous close — never adverse by itself.
    expect(testSupplyDeliveryBucket(outcome(TS(11), { merged: false }))).toBe('closed_unmerged');
    expect(testSupplyDeliveryBucket(outcome(TS(12), { skipped: true }))).toBe('skipped');
    expect(testSupplyDeliveryBucket(outcome(TS(13), {}))).toBe('pending');
  });
});

describe('foldTestSupplyOutcomes', () => {
  it('tallies only RQ-TESTSUPPLY outcomes and sums buckets to jobs', () => {
    const fold = foldTestSupplyOutcomes([
      outcome(TS(1), { merged: true }),
      outcome(TS(2), { merged: true, reverted: true }),
      outcome(TS(3), { empty: true, empty_class: 'error' }),
      outcome(TS(4), { merged: false }),
      outcome(TS(5), { skipped: true }),
      outcome(TS(6), {}),
      // Non-supply outcomes contribute nothing.
      outcome('RQ-DVL-RSI-1', { merged: true, reverted: true }),
      outcome('RQ-BATCH-X', { empty: true }),
    ]);
    expect(fold.jobs).toBe(6);
    expect(fold.evidenced).toBe(5);
    expect(fold.pending).toBe(1);
    expect(fold.held).toBe(1);
    expect(fold.reverted).toBe(1);
    expect(fold.empty).toBe(1);
    expect(fold.emptyError).toBe(1);
    expect(fold.closedUnmerged).toBe(1);
    expect(fold.skipped).toBe(1);
    expect(fold.adverse).toBe(2);
    expect(fold.adverseBuckets).toEqual(['empty', 'reverted']);
    expect(fold.held + fold.reverted + fold.brokeMaster + fold.taskFailed + fold.failureClass + fold.empty + fold.closedUnmerged + fold.skipped + fold.pending).toBe(fold.jobs);
  });

  it('caps adverse example pointers while adverse keeps counting', () => {
    const outcomes: RouterOutcome[] = [];
    for (let i = 0; i < TEST_SUPPLY_OUTCOME_MAX_EXAMPLES + 2; i++) {
      outcomes.push(outcome(TS(100 + i), { reverted: true, merged: true }));
    }
    const fold = foldTestSupplyOutcomes(outcomes);
    expect(fold.adverse).toBe(TEST_SUPPLY_OUTCOME_MAX_EXAMPLES + 2);
    expect(fold.examples).toHaveLength(TEST_SUPPLY_OUTCOME_MAX_EXAMPLES);
    // Unsafe-shaped ids still count but are never named.
    const weird = foldTestSupplyOutcomes([outcome('RQ-TESTSUPPLY-OK', { reverted: true, merged: true })]);
    expect(weird.examples).toEqual(['RQ-TESTSUPPLY-OK']);
  });
});

describe('testSupplyOutcomeBarCrossed', () => {
  it('requires min evidenced, min adverse and an adverse majority', () => {
    const base = foldTestSupplyOutcomes([]);
    expect(testSupplyOutcomeBarCrossed(base)).toBe(false);
    // Below the evidenced bar nothing emits, however adverse.
    const thin = foldTestSupplyOutcomes([
      outcome(TS(1), { reverted: true, merged: true }),
      outcome(TS(2), { empty: true }),
    ]);
    expect(thin.evidenced).toBe(2);
    expect(testSupplyOutcomeBarCrossed(thin)).toBe(false);
    // Enough evidence but under the adverse bar stays quiet.
    const mostlyHealthy = foldTestSupplyOutcomes([
      outcome(TS(1), { merged: true }),
      outcome(TS(2), { merged: true }),
      outcome(TS(3), { merged: true }),
      outcome(TS(4), { merged: false }),
      outcome(TS(5), { reverted: true, merged: true }),
    ]);
    expect(mostlyHealthy.evidenced).toBe(5);
    expect(mostlyHealthy.adverse).toBe(1);
    expect(testSupplyOutcomeBarCrossed(mostlyHealthy)).toBe(false);
    // Recurring AND predominant crosses.
    const adverse = foldTestSupplyOutcomes([
      outcome(TS(1), { merged: true }),
      outcome(TS(2), { merged: true }),
      outcome(TS(3), { reverted: true, merged: true }),
      outcome(TS(4), { empty: true }),
    ]);
    expect(adverse.evidenced).toBe(4);
    expect(adverse.adverse).toBe(2);
    expect(testSupplyOutcomeBarCrossed(adverse)).toBe(true);
  });
});

describe('testSupplyOutcomeBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'test-supply-outcome-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function runsDir(name: string, ledger?: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (ledger !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), ledger.join('\n') + '\n');
    return dir;
  }
  const opts = (dir: string, extra: Partial<TestSupplyOutcomeBacklogOptions> = {}): TestSupplyOutcomeBacklogOptions => ({
    repo: 'ashlrai/phantom', runsDir: dir, ashlarDir: join(home, 'ashlr'), authorityEvidence: [], ...extra,
  });

  /**
   * The adverse ledger: 4 evidenced supply jobs — 2 held, 1 merged-then-
   * reverted, 1 empty finish — plus non-supply jobs that must not count.
   */
  const adverseLedger = (): string[] => {
    const rows: string[] = [];
    for (const job of [TS(1), TS(2)]) {
      rows.push(claim(job), finish(job), merged(job));
    }
    rows.push(claim(TS(3)), finish(TS(3)), merged(TS(3), { reverted: true }));
    rows.push(claim(TS(4)), finish(TS(4), { empty: true, empty_class: 'no_diff', diff_files: 0, diff_lines: 0 }));
    // A pending supply job (claim only) and healthy non-supply work.
    rows.push(claim(TS(5)));
    rows.push(claim('RQ-DVL-RSI-9'), finish('RQ-DVL-RSI-9'), merged('RQ-DVL-RSI-9', { reverted: true }));
    return rows;
  };

  it('emits one delivery item while adverse supply outcomes recur', async () => {
    const dir = await runsDir('runs-hit', adverseLedger());
    const items = await testSupplyOutcomeBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'test-supply' });
    expect(item.id).toMatch(/^test-supply-outcome-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('RQ-TESTSUPPLY');
    expect(item.prompt).toContain('evidenced=4');
    expect(item.prompt).toContain('adverse=2');
    expect(item.prompt).toContain('reverted=1');
    expect(item.prompt).toContain('empty=1');
    expect(item.prompt).toContain('held=2');
    expect(item.prompt).toContain('pending=1');
    expect(item.prompt).toContain(TS(3));
    expect(item.prompt).toContain(TS(4));
    expect(item.prompt).toContain('no-change');
    // The healthy non-supply job's revert never enters the tallies.
    expect(item.prompt).not.toContain('RQ-DVL-RSI-9');
  });

  it('stays quiet on a healthy or thin supply record', async () => {
    // All held: no adverse signal.
    const healthy = await runsDir('runs-healthy', [
      claim(TS(1)), finish(TS(1)), merged(TS(1)),
      claim(TS(2)), finish(TS(2)), merged(TS(2)),
      claim(TS(3)), finish(TS(3)), merged(TS(3)),
      claim(TS(4)), finish(TS(4)), merged(TS(4)),
    ]);
    expect(await testSupplyOutcomeBacklogItems(opts(healthy))).toEqual([]);
    // Two adverse but only two evidenced — below the bar.
    const thin = await runsDir('runs-thin', [
      claim(TS(1)), finish(TS(1), { empty: true }),
      claim(TS(2)), finish(TS(2)), merged(TS(2), { reverted: true }),
    ]);
    expect(await testSupplyOutcomeBacklogItems(opts(thin))).toEqual([]);
    // No supply jobs at all.
    const none = await runsDir('runs-none', [claim('RQ-DVL-RSI-1'), finish('RQ-DVL-RSI-1'), merged('RQ-DVL-RSI-1')]);
    expect(await testSupplyOutcomeBacklogItems(opts(none))).toEqual([]);
  });

  it('stays quiet on degraded evidence and non-fleet targets', async () => {
    const dir = await runsDir('runs-degraded');
    // No jobs.jsonl at all — 'missing' is an unknown outcome set.
    expect(await testSupplyOutcomeBacklogItems(opts(dir))).toEqual([]);
    const hit = await runsDir('runs-hit2', adverseLedger());
    expect(await testSupplyOutcomeBacklogItems(opts(hit, { repo: 'ashlrai/lexicon' }))).toEqual([]);
    expect(await testSupplyOutcomeBacklogItems(opts(hit, { repo: '' }))).toEqual([]);
  });
});
