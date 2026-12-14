import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAILURE_CLASS_BACKLOG_MAX_ITEMS,
  FAILURE_CLASS_MIN_EMPTY_KNOWN,
  FAILURE_CLASS_MIN_JOBS,
  FAILURE_CLASS_MIN_RESOLVED,
  failureClassBacklogItems,
  failureClassSignals,
  foldFailureClassBaseline,
  type FailureClassItemsOptions,
} from '../src/core/improve/failure-class-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import type { FailureClassOutcomeTally } from '../src/core/router/failure-class-outcomes.js';
import type { RouterOutcome } from '../src/core/router/outcomes.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const TS = '2026-11-20T00:00:00Z';
const REPO = 'ashlrai/phantom';
const OTHER_REPO = 'ashlrai/lexicon';

/**
 * jobs.jsonl rows for one job: a launch row recording the target repo
 * (bare fleet name — dispatchd's repo-cell vocabulary), a finish row
 * carrying the recorded failure evidence (`failureReason` maps to the
 * fold's failure_reason precedence slot; `empty`/`exitCode` ride the
 * same row) and optionally the outcomes reconciler's terminal verdict
 * row carrying prUrl + outcome, which establishes the PR claim and
 * resolves merged true/false. `failureReason: null` writes a clean
 * finish — the no-recorded-failure baseline cohort. `giveUpReason`
 * writes a launch_failed give_up row instead of a finish — the
 * launch-side failure_class supplier.
 */
function jobRows(
  job: string,
  repoName: string,
  pr: number,
  verdict: 'MERGED' | 'CLOSED' | null,
  opts: { failureReason?: string | null; empty?: boolean; giveUpReason?: string; reverted?: boolean } = {},
): string[] {
  const url = `https://github.com/ashlrai/${repoName}/pull/${pr}`;
  const rows = [J({ event: 'launch', job, repo: repoName, lane: 'devin', tier: 'work', model: 'swe-2-max', ts: TS })];
  if (opts.giveUpReason !== undefined) {
    rows.push(J({
      event: 'launch_failed', job, lane: 'devin', action: 'give_up',
      reason: opts.giveUpReason, class: 'permanent', attempt: 3, max_attempts: 3, ts: TS,
    }));
  } else {
    rows.push(J({
      event: 'finish', job, lane: 'devin', ts: TS,
      ...(opts.failureReason != null ? { failure_reason: opts.failureReason } : {}),
      ...(opts.empty !== undefined ? { empty: opts.empty } : {}),
      exit_code: opts.failureReason != null ? 1 : 0,
      wall_s: 120, cost_usd: 0.5,
    }));
  }
  // A give_up job's ready line dropped at launch — it never reaches a
  // finish or the publish station, so no publish/verdict row exists.
  if (opts.giveUpReason !== undefined) return rows;
  if (verdict === null) {
    rows.push(J({ event: 'publish', job, lane: 'devin', class: 'pr', url, ts: TS }));
  } else {
    rows.push(J({
      event: 'publish', source: 'metrics-outcomes-reconciler', jobId: job, prUrl: url, outcome: verdict,
      ...(verdict === 'MERGED' ? { mergedAt: TS } : { closedAt: TS }), ts: TS,
      ...(opts.reverted === true ? { reverted: true } : {}),
    }));
  }
  return rows;
}

interface JobSpec {
  verdict: 'MERGED' | 'CLOSED' | null;
  failureReason?: string;
  empty?: boolean;
  giveUpReason?: string;
  reverted?: boolean;
}

let prSeq = 800;
/**
 * One cohort of jobs on `repoName`: every job claims pull/<n> and its
 * finish (or launch_failed give_up) row records `failureReason` as the
 * standing failure_class — null/absent writes the clean baseline
 * cohort. Returns the jobs.jsonl line set.
 */
function cohort(prefix: string, repoName: string, specs: JobSpec[]): string[] {
  const jobs: string[] = [];
  specs.forEach((spec, i) => {
    const job = `${prefix}-${i}`;
    const pr = prSeq++;
    jobs.push(...jobRows(job, repoName, pr, spec.verdict, {
      ...(spec.failureReason !== undefined ? { failureReason: spec.failureReason } : {}),
      ...(spec.empty !== undefined ? { empty: spec.empty } : {}),
      ...(spec.giveUpReason !== undefined ? { giveUpReason: spec.giveUpReason } : {}),
      ...(spec.reverted !== undefined ? { reverted: spec.reverted } : {}),
    }));
  });
  return jobs;
}

/** The healthy no-failure baseline: 8 resolved, 6 held — merge_rate 0.750. */
const baselineSpecs = (): JobSpec[] => [
  ...Array.from({ length: 6 }, (): JobSpec => ({ verdict: 'MERGED' })),
  ...Array.from({ length: 2 }, (): JobSpec => ({ verdict: 'CLOSED' })),
];

describe('failureClassBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'fail-class-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function runsDir(name: string, jobs?: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (jobs !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), jobs.join('\n') + '\n');
    return dir;
  }
  const ashlar = (): string => join(home, 'ashlr');
  const opts = (dir: string, extra: Partial<FailureClassItemsOptions> = {}): FailureClassItemsOptions => ({
    repo: REPO, runsDir: dir, ashlarDir: ashlar(), authorityEvidence: [], ...extra,
  });

  it('emits one item for a failure class whose held-merge rate trails the no-failure cohort', async () => {
    // 'agent_exit_nonzero' cohort: 9 jobs (one a launch_failed give_up
    // under the same class label — jobs count, never resolves), 6
    // resolved — 2 held, 4 closed unmerged — merge_rate 0.333 vs the
    // baseline's 0.750: gap ~0.417. A healthy 'launch_timeout' cohort
    // and a too-small 'quota' cohort ride the same window and must
    // stay silent.
    const agentExit = cohort('ax', 'phantom', [
      { verdict: 'MERGED', failureReason: 'agent_exit_nonzero' },
      { verdict: 'MERGED', failureReason: 'agent_exit_nonzero' },
      { verdict: 'CLOSED', failureReason: 'agent_exit_nonzero' },
      { verdict: 'CLOSED', failureReason: 'agent_exit_nonzero' },
      { verdict: 'CLOSED', failureReason: 'agent_exit_nonzero' },
      { verdict: 'CLOSED', failureReason: 'agent_exit_nonzero' },
      { verdict: null, failureReason: 'agent_exit_nonzero' },
      { verdict: null, failureReason: 'agent_exit_nonzero' },
      { verdict: null, giveUpReason: 'local_backend_unavailable' },
    ]);
    const healthy = cohort('hl', 'phantom', Array.from({ length: 8 }, (): JobSpec => ({ verdict: 'MERGED', failureReason: 'launch_timeout' })));
    const tiny = cohort('ty', 'phantom', Array.from({ length: 3 }, (): JobSpec => ({ verdict: 'CLOSED', failureReason: 'quota' })));
    const base = cohort('base', 'phantom', baselineSpecs());
    const dir = await runsDir('runs-gap', [...agentExit, ...healthy, ...tiny, ...base]);

    const items = await failureClassBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'failure-classes' });
    expect(item.id).toMatch(/^fail-class-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('agent_exit_nonzero');
    expect(item.title).toContain('held merges');
    expect(item.prompt).toContain('merge_gap:');
    expect(item.prompt).toContain("'agent_exit_nonzero'");
    expect(item.prompt).toContain('0.333');
    expect(item.prompt).toContain('0.750');
    expect(item.prompt).toContain('jobs.jsonl');
    expect(item.prompt).toContain('phm router outcomes');
    // The healthy and undersized cohorts' classes stay out of the item.
    expect(item.prompt).not.toContain("'launch_timeout'");
    expect(item.prompt).not.toContain("'quota'");
  });

  it('emits for a class cohort whose resolved merges keep coming back reverted, even at a level merge rate', async () => {
    // 'authentication' cohort: 8 resolved — 2 held, 4 reverted, 2
    // closed-unmerged — merge_rate 0.250 matching a deliberately equal
    // baseline 0.250, so only revert_share can fire.
    const auth = cohort('au', 'phantom', [
      { verdict: 'MERGED', failureReason: 'authentication' },
      { verdict: 'MERGED', failureReason: 'authentication' },
      { verdict: 'MERGED', reverted: true, failureReason: 'authentication' },
      { verdict: 'MERGED', reverted: true, failureReason: 'authentication' },
      { verdict: 'MERGED', reverted: true, failureReason: 'authentication' },
      { verdict: 'MERGED', reverted: true, failureReason: 'authentication' },
      { verdict: 'CLOSED', failureReason: 'authentication' },
      { verdict: 'CLOSED', failureReason: 'authentication' },
    ]);
    const weakBase = cohort('wb', 'phantom', [
      { verdict: 'MERGED' }, { verdict: 'MERGED' },
      ...Array.from({ length: 6 }, (): JobSpec => ({ verdict: 'CLOSED' })),
    ]);
    const dir = await runsDir('runs-revert', [...auth, ...weakBase]);

    const items = await failureClassBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.title).toContain('authentication');
    expect(item.title).toContain('reverted merges');
    expect(item.prompt).toContain('revert_share');
    expect(item.prompt).toContain('4 of the cohort');
    expect(item.prompt).not.toContain('merge_gap:');
  });

  it('emits for a class cohort whose finishes keep producing no diff, even where merge rate is unmeasured', async () => {
    // 'tool_missing' cohort: 8 jobs, every finish recorded empty:true
    // under the class, only 3 resolved verdicts — under the resolved
    // floor so merge_gap and revert_share cannot fire — but 8 known
    // finish verdicts at 8 empty crosses empty_share alone.
    const tools = cohort('tl', 'phantom', [
      { verdict: 'MERGED', failureReason: 'tool_missing', empty: true },
      { verdict: 'MERGED', failureReason: 'tool_missing', empty: true },
      { verdict: 'CLOSED', failureReason: 'tool_missing', empty: true },
      ...Array.from({ length: 5 }, (): JobSpec => ({ verdict: null, failureReason: 'tool_missing', empty: true })),
    ]);
    const base = cohort('eb', 'phantom', baselineSpecs());
    const dir = await runsDir('runs-empty', [...tools, ...base]);

    const items = await failureClassBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.title).toContain('tool_missing');
    expect(item.title).toContain('finishing empty');
    expect(item.prompt).toContain('empty_share');
    expect(item.prompt).toContain('8 of the cohort');
    expect(item.prompt).not.toContain('merge_gap:');
    expect(item.prompt).not.toContain('revert_share:');
  });

  it('stays quiet for healthy, undersized or unresolved-thin cohorts', async () => {
    // 'provider_rate_limit' cohort recovers every time: merge_rate
    // 1.000 beats the 0.750 baseline — transient cause, no signal.
    const healthy = cohort('hp', 'phantom', Array.from({ length: 8 }, (): JobSpec => ({ verdict: 'MERGED', failureReason: 'provider_rate_limit' })));
    // 'sandbox_denied' cohort is adverse but only 3 jobs — under the
    // recurring floor.
    const tiny = cohort('ts', 'phantom', Array.from({ length: 3 }, (): JobSpec => ({ verdict: 'CLOSED', failureReason: 'sandbox_denied' })));
    // A 'launch_script_error' cohort with jobs but almost no resolved
    // verdicts: rates stay unknown, never a guessed failure.
    const pending = cohort('pe', 'phantom', Array.from({ length: 8 }, (): JobSpec => ({ verdict: null, failureReason: 'launch_script_error' })));
    const base = cohort('qb', 'phantom', baselineSpecs());
    const dir = await runsDir('runs-quiet', [...healthy, ...tiny, ...pending, ...base]);

    expect(await failureClassBacklogItems(opts(dir))).toEqual([]);
  });

  it('attributes outcomes to their recorded repo — another repository never leaks', async () => {
    // Adverse 'agent_exit_nonzero' cohorts on both repositories, each
    // with its own clean baseline: phantom discovery sees only phantom
    // cells, lexicon discovery only lexicon cells, and the (repo,
    // class) identity hash keeps their item ids distinct.
    const lex = cohort('lx', 'lexicon', [
      { verdict: 'MERGED', failureReason: 'agent_exit_nonzero' },
      { verdict: 'MERGED', failureReason: 'agent_exit_nonzero' },
      ...Array.from({ length: 6 }, (): JobSpec => ({ verdict: 'CLOSED', failureReason: 'agent_exit_nonzero' })),
    ]);
    const lexBase = cohort('lb', 'lexicon', baselineSpecs());
    const phan = cohort('ph', 'phantom', [
      { verdict: 'MERGED', failureReason: 'agent_exit_nonzero' },
      { verdict: 'MERGED', failureReason: 'agent_exit_nonzero' },
      ...Array.from({ length: 6 }, (): JobSpec => ({ verdict: 'CLOSED', failureReason: 'agent_exit_nonzero' })),
    ]);
    const phanBase = cohort('pb', 'phantom', baselineSpecs());
    const dir = await runsDir('runs-repo', [...lex, ...lexBase, ...phan, ...phanBase]);

    const phantomItems = await failureClassBacklogItems(opts(dir));
    expect(phantomItems).toHaveLength(1);
    expect(phantomItems[0]).toMatchObject({ repo: REPO });
    const lexItems = await failureClassBacklogItems(opts(dir, { repo: OTHER_REPO }));
    expect(lexItems).toHaveLength(1);
    expect(lexItems[0]).toMatchObject({ repo: OTHER_REPO, area: 'failure-classes' });
    expect(lexItems[0]!.id).not.toBe(phantomItems[0]!.id);
    // A bare fleet-name target resolves the same repository.
    expect(await failureClassBacklogItems(opts(dir, { repo: 'lexicon' }))).toHaveLength(1);
  });

  it('emits nothing for a missing or degraded jobs ledger', async () => {
    const empty = await runsDir('runs-empty-dir');
    expect(await failureClassBacklogItems(opts(empty))).toEqual([]);
    expect(await failureClassBacklogItems(opts(join(home, 'no-such')))).toEqual([]);
    // A jobs ledger with outcomes but no recorded failure_class at
    // all: no cells, no baseline contrast, honest silence.
    const clean = await runsDir('runs-clean', cohort('cl', 'phantom', baselineSpecs()));
    expect(await failureClassBacklogItems(opts(clean))).toEqual([]);
  });

  it('honours the recurring floor, resolved floor, gap bar, item limit and stable ids', async () => {
    const agentExit = cohort('gs', 'phantom', [
      { verdict: 'MERGED', failureReason: 'agent_exit_nonzero' },
      { verdict: 'MERGED', failureReason: 'agent_exit_nonzero' },
      ...Array.from({ length: 4 }, (): JobSpec => ({ verdict: 'CLOSED', failureReason: 'agent_exit_nonzero' })),
      { verdict: null, failureReason: 'agent_exit_nonzero' },
      { verdict: null, failureReason: 'agent_exit_nonzero' },
    ]);
    const base = cohort('gb', 'phantom', baselineSpecs());
    const dir = await runsDir('runs-stable', [...agentExit, ...base]);
    const o = opts(dir);
    const first = await failureClassBacklogItems(o);
    const second = await failureClassBacklogItems(o);
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    expect(first).toHaveLength(1);
    // A raised resolved floor above the fixture's 6 resolved verdicts
    // silences the cell; a raised recurring floor above 8 jobs does too.
    expect(await failureClassBacklogItems(opts(dir, { minResolved: 9 }))).toEqual([]);
    expect(await failureClassBacklogItems(opts(dir, { minJobs: 20 }))).toEqual([]);
    // A raised gap bar above the fixture's ~0.417 deficit silences it.
    expect(await failureClassBacklogItems(opts(dir, { mergeGap: 0.6 }))).toEqual([]);
    expect(await failureClassBacklogItems(opts(dir, { limit: 0 }))).toHaveLength(1);
    expect(FAILURE_CLASS_MIN_JOBS).toBeGreaterThan(0);
    expect(FAILURE_CLASS_MIN_RESOLVED).toBeGreaterThan(0);
    expect(FAILURE_CLASS_MIN_EMPTY_KNOWN).toBeGreaterThan(0);
    expect(FAILURE_CLASS_BACKLOG_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('pure folds: baseline tallies only the no-recorded-failure cohort', () => {
    const outcome = (over: Partial<RouterOutcome>): RouterOutcome => ({
      schema: 'router.outcome.v1', job_id: 'j', lane: 'devin', model: 'm1', tier: 'work', work_class: null, repo: 'phantom', area: null, batch: null, batch_size: null,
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
    } as RouterOutcome);
    const clean = foldFailureClassBaseline([
      outcome({ job_id: 'a', merged: true }),
      outcome({ job_id: 'b', merged: true, reverted: true }),
      outcome({ job_id: 'c', merged: false }),
      outcome({ job_id: 'd', merged: null }),
      outcome({ job_id: 'e', failure_class: 'quota', merged: true }),
    ]);
    expect(clean).toEqual({ jobs: 4, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333 });

    const cell = (over: Partial<FailureClassOutcomeTally>): FailureClassOutcomeTally => ({
      failure_class: 'agent_exit_nonzero', jobs: 0, resolved: 0, held: 0, reverted: 0,
      merge_rate: null, ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null, wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      ...over,
    });
    const baseline = { jobs: 8, resolved: 8, held: 6, reverted: 0, merge_rate: 0.75 };
    // Below either resolved floor: merge_gap and revert_share cannot fire.
    expect(failureClassSignals(cell({ resolved: 5, merge_rate: 0, reverted: 3 }), baseline, 6, 0.25))
      .toEqual({ merge_gap: false, revert_share: false, empty_share: false });
    expect(failureClassSignals(cell({ resolved: 6, merge_rate: 0.2 }), { ...baseline, resolved: 5 }, 6, 0.25))
      .toEqual({ merge_gap: false, revert_share: false, empty_share: false });
    // The gap fires only across the bar.
    expect(failureClassSignals(cell({ resolved: 6, merge_rate: 0.4 }), baseline, 6, 0.25).merge_gap).toBe(true);
    expect(failureClassSignals(cell({ resolved: 6, merge_rate: 0.6 }), baseline, 6, 0.25).merge_gap).toBe(false);
    // Revert share needs both the count floor and the third-of-resolved share.
    expect(failureClassSignals(cell({ resolved: 6, merge_rate: 0.75, reverted: 2 }), baseline, 6, 0.25).revert_share).toBe(true);
    expect(failureClassSignals(cell({ resolved: 6, merge_rate: 0.75, reverted: 1 }), baseline, 6, 0.25).revert_share).toBe(false);
    expect(failureClassSignals(cell({ resolved: 7, merge_rate: 0.75, reverted: 2 }), baseline, 6, 0.25).revert_share).toBe(false);
    // Empty share needs the known-verdict floor, the empty count and the half share.
    expect(failureClassSignals(cell({ empty_known: 4, empty: 3 }), baseline, 6, 0.25).empty_share).toBe(true);
    expect(failureClassSignals(cell({ empty_known: 4, empty: 2 }), baseline, 6, 0.25).empty_share).toBe(false);
    expect(failureClassSignals(cell({ empty_known: 3, empty: 3 }), baseline, 6, 0.25).empty_share).toBe(false);
    // A null rate is unknown, never a zero — no gap can be computed.
    expect(failureClassSignals(cell({ resolved: 6, merge_rate: null }), baseline, 6, 0.25).merge_gap).toBe(false);
  });

  it('appends failure-class items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    const agentExit = cohort('di', 'phantom', [
      { verdict: 'MERGED', failureReason: 'agent_exit_nonzero' },
      { verdict: 'MERGED', failureReason: 'agent_exit_nonzero' },
      ...Array.from({ length: 4 }, (): JobSpec => ({ verdict: 'CLOSED', failureReason: 'agent_exit_nonzero' })),
      { verdict: null, failureReason: 'agent_exit_nonzero' },
      { verdict: null, failureReason: 'agent_exit_nonzero' },
    ]);
    const base = cohort('db', 'phantom', baselineSpecs());
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), [...agentExit, ...base].join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const classItems = first.items.filter((i) => i.id.startsWith('fail-class-'));
    expect(classItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(classItems)).toBe(1);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fail-class-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fail-class-'))).toHaveLength(1);
  });
});
