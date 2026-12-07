import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BATCH_COHORT_BACKLOG_MAX_ITEMS,
  BATCH_COHORT_MIN_RESOLVED,
  BATCH_COHORT_MIN_TASK,
  BATCH_COHORT_MERGE_GAP,
  batchCohortBacklogItems,
  batchCohortSignals,
  foldBatchCohortOutcomes,
  type BatchCohortBacklogOptions,
  type BatchCohortOutcomes,
  type BatchCohortTally,
} from '../src/core/improve/batch-cohort-backlog.js';
import { foldRouterOutcomes, type RouterOutcome } from '../src/core/router/outcomes.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const BID = 'RQ-BATCH-PHANTOM-IMP-A1B2C3D4';
const BID2 = 'RQ-BATCH-PHANTOM-TST-E5F6A7B8';

/**
 * A jobs.jsonl row in the shape dispatchd's metric() writes: batch_claim
 * stamps the shared batch's session id in `batch` on every member,
 * task_outcome restamps it at session reap with the member's end word,
 * finish carries the member's `.bundled-in` handoff link in `bundle`
 * (the batch id for done/skipped members, an explicit null on every
 * other finish), claim records no batch, and phase MERGED/CLOSED the
 * standing merge verdict (reverted:true marks a merge the fleet later
 * undid).
 */
const batchClaim = (job: string, batch = BID): string =>
  J({ event: 'batch_claim', job, batch, repo: 'phantom', lane: 'claude', tier: 'work', model: 'synthetic-model' });
const soloClaim = (job: string): string =>
  J({ event: 'claim', job, repo: 'phantom', lane: 'claude', tier: 'work', model: 'synthetic-model' });
const finish = (job: string, bundle: string | null = null, over: Record<string, unknown> = {}): string =>
  J({ event: 'finish', job, lane: 'claude', wall_s: 120, exit_code: 0, empty: false, diff_files: 3, diff_lines: 40, bundle, ...over });
const taskOutcome = (job: string, outcome: string, batch = BID): string =>
  J({ event: 'task_outcome', job, batch, lane: 'claude', repo: 'phantom', outcome, model: 'synthetic-model' });
const merged = (job: string, over: Record<string, unknown> = {}): string =>
  J({ job, phase: 'MERGED', lane: 'claude', model: 'synthetic-model', tier: 'work', ...over });
const closed = (job: string): string =>
  J({ job, phase: 'CLOSED', lane: 'claude', model: 'synthetic-model', tier: 'work' });

/** One RouterOutcome literal in the fold's own shape for pure-fold tests. */
function outcome(job_id: string, over: Partial<RouterOutcome> = {}): RouterOutcome {
  return {
    schema: 'router.outcome.v1', job_id, lane: 'claude', model: 'synthetic-model', tier: 'work', work_class: null, repo: null, area: null, batch: null, batch_size: null,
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
    merge_queue: null, cross_review: null, review_load: null,
    launch_cost_status: null, launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null,
    modeled_cost_usd: null,
    task_hash: null, prompt_hash: null, base_sha: null, rebase_hash: null,
    publish_class: null, publish_inferred: null,
    passk: null,
    ...over,
  } as RouterOutcome;
}

const tally = (cohort: 'batched' | 'solo', over: Partial<BatchCohortTally> = {}): BatchCohortTally => ({
  cohort, jobs: 0, resolved: 0, held: 0, reverted: 0,
  merge_rate: null, ci_first_pass_known: 0, ci_first_pass_rate: null,
  cost_known: 0, cost_usd_mean: null, wall_known: 0, wall_s_mean: null,
  empty_known: 0, empty: 0, empty_rate: null,
  task_known: 0, task_done: 0, task_skipped: 0, task_failed: 0, task_deferred: 0, task_unreported: 0,
  repos_known: 0,
  ...over,
});

const cohorts = (batched: Partial<BatchCohortTally>, solo: Partial<BatchCohortTally>, unattributed = 0): BatchCohortOutcomes => ({
  batched: tally('batched', batched),
  solo: tally('solo', solo),
  unattributed,
});

describe('router outcome batch fold', () => {
  it('folds batch membership from batch_claim, task_outcome and finish.bundle receipts', () => {
    const fold = foldRouterOutcomes([
      // A handed-off member: claim, reap word and publish link all name the session.
      batchClaim('E1'),
      taskOutcome('E1', 'done'),
      finish('E1', BID),
      merged('E1'),
      // A member requeued after its session: the solo claim and the null-bundle
      // finish clear the earlier membership — its shipped outcome ran solo.
      batchClaim('E2'),
      taskOutcome('E2', 'failed'),
      soloClaim('E2'),
      finish('E2', null),
      merged('E2'),
      // A member whose claim receipt aged out: the reap word still names the session.
      taskOutcome('E3', 'skipped'),
      finish('E3', BID),
      closed('E3'),
      // Only the publish link survived: bundle alone still ties the job to the batch.
      finish('E4', BID2),
      merged('E4'),
      // A later batch_claim replaces an earlier session id.
      batchClaim('E5', BID),
      batchClaim('E5', BID2),
      taskOutcome('E5', 'done', BID2),
      finish('E5', BID2),
      merged('E5'),
      // A null-bundle finish alone clears standing membership.
      batchClaim('E6'),
      taskOutcome('E6', 'done'),
      finish('E6', null),
      merged('E6'),
      // Malformed session ids validate to null, never recorded raw.
      batchClaim('E7', 'not-a-batch-id'),
      J({ event: 'task_outcome', job: 'E7', batch: 'RQ-BATCH-', lane: 'claude', repo: 'phantom', outcome: 'done', model: 'm' }),
      finish('E7', 'garbage bundle'),
      merged('E7'),
      // Rows of every other event never touch the standing membership.
      batchClaim('E8'),
      taskOutcome('E8', 'done'),
      J({ event: 'launch', job: 'E8', lane: 'claude' }),
      J({ event: 'publish', job: 'E8', lane: 'claude' }),
      finish('E8', BID),
      merged('E8'),
      // A solo job never records a batch.
      soloClaim('E9'),
      finish('E9', null),
      merged('E9'),
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('E1')?.batch).toBe(BID);
    expect(byId.get('E2')?.batch).toBeNull();
    expect(byId.get('E2')?.task_outcome).toBe('failed');
    expect(byId.get('E3')?.batch).toBe(BID);
    expect(byId.get('E4')?.batch).toBe(BID2);
    expect(byId.get('E5')?.batch).toBe(BID2);
    expect(byId.get('E6')?.batch).toBeNull();
    expect(byId.get('E7')?.batch).toBeNull();
    expect(byId.get('E8')?.batch).toBe(BID);
    expect(byId.get('E9')?.batch).toBeNull();
  });
});

describe('foldBatchCohortOutcomes', () => {
  it('splits outcomes into batched, solo and unattributed cohorts with honest denominators', () => {
    const result = foldBatchCohortOutcomes([
      outcome('B1', { batch: BID, repo: 'phantom', merged: true, empty: false, task_outcome: 'done', cost_usd: 1, wall_s: 100, ci_first_pass: true }),
      outcome('B2', { batch: BID, repo: 'phantom', merged: true, reverted: true, task_outcome: 'failed' }),
      outcome('B3', { batch: BID2, repo: 'lexicon', merged: false, task_outcome: 'deferred' }),
      outcome('B4', { batch: BID, repo: 'phantom', merged: null, task_outcome: null }),
      outcome('S1', { batch: null, repo: 'phantom', merged: true, empty: true, cost_usd: 2, wall_s: 200, ci_first_pass: false }),
      outcome('S2', { batch: null, repo: 'phantom', merged: false }),
      // No batch receipt and no recorded repo: joins neither cohort.
      outcome('U1', { batch: null, repo: null, merged: true }),
      // An unrecognized task_outcome word counts in jobs but not task_known.
      outcome('B5', { batch: BID, repo: 'phantom', task_outcome: 'exploded' }),
    ]);
    expect(result.unattributed).toBe(1);
    expect(result.batched).toMatchObject({
      cohort: 'batched', jobs: 5, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1, wall_known: 1, wall_s_mean: 100,
      empty_known: 1, empty: 0, empty_rate: 0,
      task_known: 3, task_done: 1, task_skipped: 0, task_failed: 1, task_deferred: 1, task_unreported: 0,
      repos_known: 2,
    });
    expect(result.solo).toMatchObject({
      cohort: 'solo', jobs: 2, resolved: 2, held: 1, reverted: 0,
      merge_rate: 0.5, ci_first_pass_known: 1, ci_first_pass_rate: 0,
      cost_known: 1, cost_usd_mean: 2, wall_known: 1, wall_s_mean: 200,
      empty_known: 1, empty: 1, empty_rate: 1,
      task_known: 0, repos_known: 1,
    });
  });

  it('keeps every rate and mean null on a zero denominator — unknown never becomes zero', () => {
    const result = foldBatchCohortOutcomes([outcome('S1', { repo: 'phantom' })]);
    expect(result.batched.jobs).toBe(0);
    expect(result.solo).toMatchObject({
      jobs: 1, resolved: 0, held: 0, reverted: 0,
      merge_rate: null, ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null, wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null, task_known: 0, repos_known: 1,
    });
    expect(result.unattributed).toBe(0);
  });
});

describe('batchCohortSignals', () => {
  it('fires merge_gap only when both cohorts are deep enough and the gap is material', () => {
    const deep = { resolved: BATCH_COHORT_MIN_RESOLVED, merge_rate: 0.5 };
    const soloStrong = { resolved: BATCH_COHORT_MIN_RESOLVED, merge_rate: 1 };
    expect(batchCohortSignals(cohorts(deep, soloStrong)).merge_gap).toBe(true);
    // Exactly at the gap boundary still fires; one resolved verdict short never does.
    expect(batchCohortSignals(cohorts(
      { resolved: BATCH_COHORT_MIN_RESOLVED, merge_rate: 0.75 },
      { resolved: BATCH_COHORT_MIN_RESOLVED, merge_rate: 1 },
    )).merge_gap).toBe(true);
    expect(batchCohortSignals(cohorts(
      { ...deep, resolved: BATCH_COHORT_MIN_RESOLVED - 1 },
      soloStrong,
    )).merge_gap).toBe(false);
    expect(batchCohortSignals(cohorts(
      deep,
      { ...soloStrong, resolved: BATCH_COHORT_MIN_RESOLVED - 1 },
    )).merge_gap).toBe(false);
    // A sub-gap difference is composition noise, not a signal.
    expect(batchCohortSignals(cohorts(
      { resolved: BATCH_COHORT_MIN_RESOLVED, merge_rate: 0.8 },
      { resolved: BATCH_COHORT_MIN_RESOLVED, merge_rate: 1 },
    )).merge_gap).toBe(false);
    expect(BATCH_COHORT_MERGE_GAP).toBe(0.25);
  });

  it('fires member_retry only above the tuner completion complement at the recorded floor', () => {
    expect(batchCohortSignals(cohorts(
      { task_known: BATCH_COHORT_MIN_TASK, task_failed: 4, task_done: 4 },
      {},
    )).member_retry).toBe(true);
    // One fewer known word or one fewer retry never fires.
    expect(batchCohortSignals(cohorts(
      { task_known: BATCH_COHORT_MIN_TASK - 1, task_failed: 4, task_done: 3 },
      {},
    )).member_retry).toBe(false);
    expect(batchCohortSignals(cohorts(
      { task_known: BATCH_COHORT_MIN_TASK, task_failed: 3, task_done: 5 },
      {},
    )).member_retry).toBe(false);
    // Retry words on the solo cohort never count — task_outcome is member evidence.
    expect(batchCohortSignals(cohorts(
      {},
      { task_known: BATCH_COHORT_MIN_TASK, task_failed: 8 },
    )).member_retry).toBe(false);
  });
});

describe('batchCohortBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'batch-cohort-backlog-'));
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
  const opts = (dir: string, extra: Partial<BatchCohortBacklogOptions> = {}): BatchCohortBacklogOptions => ({
    repo: 'ashlrai/phantom', runsDir: dir, ashlarDir: join(home, 'ashlr'), authorityEvidence: [], ...extra,
  });

  /** A handed-off batched member with a recorded merge verdict. */
  const batchedMember = (job: string, verdict: 'held' | 'closed' | 'reverted', batch = BID): string[] => [
    batchClaim(job, batch),
    taskOutcome(job, 'done', batch),
    finish(job, batch),
    verdict === 'held' ? merged(job) : verdict === 'reverted' ? merged(job, { reverted: true }) : closed(job),
  ];
  /** A requeued member: session word recorded, still attributed to the batch, no verdict yet. */
  const retriedMember = (job: string, word: string, batch = BID2): string[] => [
    batchClaim(job, batch),
    taskOutcome(job, word, batch),
  ];
  /** A solo job with a recorded merge verdict. */
  const soloMember = (job: string, verdict: 'held' | 'closed' = 'held'): string[] => [
    soloClaim(job),
    finish(job, null),
    verdict === 'held' ? merged(job) : closed(job),
  ];

  /**
   * The adverse ledger: the batched cohort resolves 8 verdicts with only
   * 2 held (merge_rate 0.25) against a solo cohort holding all 8 (rate
   * 1.0) — the merge-gap bar — and records 7 retry words of 16 member
   * outcomes — above the tuner's 0.6 completion complement — the
   * member-retry bar.
   */
  const adverseLedger = (): string[] => {
    const rows: string[] = [];
    for (let i = 1; i <= 8; i++) rows.push(...batchedMember(`B${i}`, i <= 2 ? 'held' : 'closed'));
    for (const [i, word] of ['failed', 'failed', 'deferred', 'unreported', 'failed', 'deferred', 'unreported', 'done'].entries()) {
      rows.push(...retriedMember(`T${i + 1}`, word));
    }
    for (let i = 1; i <= 8; i++) rows.push(...soloMember(`S${i}`));
    return rows;
  };

  it('emits one item per crossed signal with recorded evidence in the prompt', async () => {
    const dir = await runsDir('runs-hit', adverseLedger());
    const items = await batchCohortBacklogItems(opts(dir));
    expect(items).toHaveLength(2);
    const gap = items.find((i) => i.id.startsWith('batch-cohort-merge-gap-'))!;
    const retry = items.find((i) => i.id.startsWith('batch-cohort-member-retry-'))!;
    for (const item of items) {
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'batch-cohort-outcomes' });
      expect(validBacklogItem(item)).not.toBeNull();
    }
    expect(gap.title).toContain('Batched jobs trail solo jobs');
    expect(gap.prompt).toContain('merge_rate=0.25(8 known)');
    expect(gap.prompt).toContain('merge_rate=1(8 known)');
    expect(gap.prompt).toContain('batched: jobs=16');
    expect(gap.prompt).toContain('solo: jobs=8');
    expect(gap.prompt).toContain('batch_claim');
    expect(gap.prompt).toContain('bundle');
    expect(gap.prompt).toContain('phm router outcomes');
    expect(gap.prompt).toContain('no-change');
    expect(retry.title).toContain('requeueing members');
    expect(retry.prompt).toContain('failed, deferred or unreported');
    expect(retry.prompt).toContain('task_outcome=done:9,skipped:0,failed:3,deferred:2,unreported:2(16 known)');
    expect(retry.prompt).toContain('7 requeued back to solo');
  });

  it('emits nothing below the bars, for another repository, or on a missing ledger', async () => {
    // Below every bar: batched holds 7 of 8 resolved (rate 0.875 vs solo
    // 1.0 — a 0.125 gap under the 0.25 bar) and only 3 retry words of 16.
    const mild = await runsDir('runs-mild', [
      ...[1, 2, 3, 4, 5, 6, 7, 8].flatMap((i) => batchedMember(`M${i}`, i <= 7 ? 'held' : 'closed')),
      ...['failed', 'failed', 'failed', 'done', 'done', 'done', 'done', 'done'].flatMap((w, i) => retriedMember(`N${i + 1}`, w)),
      ...[1, 2, 3, 4, 5, 6, 7, 8].flatMap((i) => soloMember(`S${i}`)),
    ]);
    expect(await batchCohortBacklogItems(opts(mild))).toEqual([]);

    const dir = await runsDir('runs-repo', adverseLedger());
    expect(await batchCohortBacklogItems(opts(dir, { repo: 'ashlrai/other' }))).toEqual([]);
    expect(await batchCohortBacklogItems(opts(dir, { repo: 'AshlrAI/Phantom' }))).toHaveLength(2);

    const empty = await runsDir('runs-empty');
    expect(await batchCohortBacklogItems(opts(empty))).toEqual([]);
    expect(await batchCohortBacklogItems(opts(join(home, 'no-such')))).toEqual([]);
    const notFile = join(home, 'runs-notfile');
    await mkdir(join(notFile, 'metrics', 'jobs.jsonl'), { recursive: true });
    expect(await batchCohortBacklogItems(opts(notFile))).toEqual([]);
  });

  it('honours the item limit and derives stable ids across refreshes', async () => {
    const dir = await runsDir('runs-many', adverseLedger());
    const o = opts(dir);
    const first = await batchCohortBacklogItems(o);
    const second = await batchCohortBacklogItems(o);
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    const limited = await batchCohortBacklogItems(opts(dir, { limit: 1 }));
    expect(limited).toHaveLength(1);
    expect(BATCH_COHORT_BACKLOG_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('appends batch-cohort items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), adverseLedger().join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const cohortItems = first.items.filter((i) => i.id.startsWith('batch-cohort-'));
    expect(cohortItems).toHaveLength(2);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(cohortItems)).toBe(2);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('batch-cohort-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('batch-cohort-'))).toHaveLength(2);
  });
});
