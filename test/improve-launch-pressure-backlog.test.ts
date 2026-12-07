import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LAUNCH_PRESSURE_BACKLOG_MAX_ITEMS,
  LAUNCH_PRESSURE_EMPTY_GAP,
  LAUNCH_PRESSURE_MIN_EMPTY,
  LAUNCH_PRESSURE_MIN_EMPTY_KNOWN,
  LAUNCH_PRESSURE_MIN_RESOLVED,
  LAUNCH_PRESSURE_MERGE_GAP,
  foldLaunchPressureOutcomes,
  launchPressureBacklogItems,
  launchPressureSignals,
  type LaunchPressureBacklogOptions,
  type LaunchPressureOutcomes,
  type LaunchPressureTally,
} from '../src/core/improve/launch-pressure-backlog.js';
import { foldRouterOutcomes, type RouterOutcome } from '../src/core/router/outcomes.js';
import { MEMORY_GUARD } from '../src/core/resources/lane-autopilot.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/**
 * A jobs.jsonl row in the shape dispatchd's metric() writes: `launch`
 * receipts stamp the tick's mem() host vitals (mem_free_pct /
 * swap_gb) on every successful spawn, `claim` rows carry the dispatch
 * identity, finish carries the worker verdict (empty/exit_code/wall_s),
 * and phase MERGED/CLOSED rows the standing merge verdict (reverted:true
 * marks a merge the fleet later undid).
 */
const launch = (job: string, over: Record<string, unknown> = {}): string =>
  J({ event: 'launch', job, repo: 'phantom', lane: 'claude', tier: 'work', model: 'synthetic-model',
    mem_free_pct: 55, swap_gb: 4, batch_size: 1, ...over });
const claim = (job: string): string =>
  J({ event: 'claim', job, repo: 'phantom', lane: 'claude', tier: 'work', model: 'synthetic-model' });
const finish = (job: string, over: Record<string, unknown> = {}): string =>
  J({ event: 'finish', job, lane: 'claude', wall_s: 120, exit_code: 0, empty: false, diff_files: 3, diff_lines: 40, ...over });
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

const tally = (cohort: 'pressured' | 'unpressured', over: Partial<LaunchPressureTally> = {}): LaunchPressureTally => ({
  cohort, jobs: 0, resolved: 0, held: 0, reverted: 0,
  merge_rate: null, ci_first_pass_known: 0, ci_first_pass_rate: null,
  cost_known: 0, cost_usd_mean: null, wall_known: 0, wall_s_mean: null,
  empty_known: 0, empty: 0, empty_rate: null,
  exit_known: 0, exit_nonzero: 0,
  free_known: 0, swap_known: 0, swap_over: 0,
  repos_known: 0, lanes_known: 0,
  ...over,
});

const cohorts = (pressured: Partial<LaunchPressureTally>, unpressured: Partial<LaunchPressureTally>, unrecorded = 0): LaunchPressureOutcomes => ({
  pressured: tally('pressured', pressured),
  unpressured: tally('unpressured', unpressured),
  unrecorded,
});

describe('router outcome launch-vitals fold', () => {
  it('folds launch_mem_free_pct/launch_swap_gb from launch receipts under newest-launch-stands', () => {
    const fold = foldRouterOutcomes([
      // A pressured launch: free memory below the guard's low line.
      launch('L1', { mem_free_pct: 12, swap_gb: 3 }),
      claim('L1'),
      finish('L1'),
      merged('L1'),
      // A clean launch: both readings recorded above the severe legs.
      launch('L2', { mem_free_pct: 60, swap_gb: 2 }),
      claim('L2'),
      finish('L2'),
      closed('L2'),
      // A later launch replaces the pair wholesale.
      launch('L3', { mem_free_pct: 70, swap_gb: 1 }),
      launch('L3', { mem_free_pct: 9, swap_gb: 60 }),
      claim('L3'),
      finish('L3'),
      merged('L3'),
      // A launch whose readings came back unmeasured clears the earlier
      // posture rather than attributing a stale reading to the last dispatch.
      launch('L4', { mem_free_pct: 15, swap_gb: 50 }),
      J({ event: 'launch', job: 'L4', lane: 'claude', repo: 'phantom' }),
      claim('L4'),
      finish('L4'),
      merged('L4'),
      // A vitals-less dialect launch that resolves to the job (the node
      // pool's session rows key identity on `jobId`, not `job`) clears
      // the pair — the last recorded launch genuinely recorded no host
      // posture, which is unknown, never a guessed reading.
      launch('L5', { mem_free_pct: 80, swap_gb: 1 }),
      J({ event: 'launch', jobId: 'L5', lane: 'node', repo: 'phantom', schema: 'fleet.session-pool.v1' }),
      claim('L5'),
      finish('L5'),
      merged('L5'),
      // Malformed readings drop to null without discarding the other.
      launch('L6', { mem_free_pct: 140, swap_gb: 'lots' }),
      claim('L6'),
      finish('L6'),
      merged('L6'),
      // Rows of every other event never touch the standing vitals.
      launch('L7', { mem_free_pct: 33, swap_gb: 6 }),
      claim('L7'),
      J({ event: 'finish', job: 'L7', lane: 'claude', wall_s: 60, exit_code: 0 }),
      J({ event: 'publish', job: 'L7', lane: 'claude' }),
      merged('L7'),
      // A claimed job that never launched records no posture.
      claim('L8'),
      finish('L8'),
      merged('L8'),
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('L1')).toMatchObject({ launch_mem_free_pct: 12, launch_swap_gb: 3 });
    expect(byId.get('L2')).toMatchObject({ launch_mem_free_pct: 60, launch_swap_gb: 2 });
    expect(byId.get('L3')).toMatchObject({ launch_mem_free_pct: 9, launch_swap_gb: 60 });
    expect(byId.get('L4')).toMatchObject({ launch_mem_free_pct: null, launch_swap_gb: null });
    expect(byId.get('L5')).toMatchObject({ launch_mem_free_pct: null, launch_swap_gb: null });
    expect(byId.get('L6')).toMatchObject({ launch_mem_free_pct: null, launch_swap_gb: null });
    expect(byId.get('L7')).toMatchObject({ launch_mem_free_pct: 33, launch_swap_gb: 6 });
    expect(byId.get('L8')).toMatchObject({ launch_mem_free_pct: null, launch_swap_gb: null });
  });
});

describe('foldLaunchPressureOutcomes', () => {
  it('splits outcomes into pressured, unpressured and unrecorded cohorts with honest denominators', () => {
    const result = foldLaunchPressureOutcomes([
      // Pressured via the free leg.
      outcome('P1', { launch_mem_free_pct: MEMORY_GUARD.lowFreePct - 1, launch_swap_gb: 2, repo: 'phantom', lane: 'claude', merged: true, empty: false, exit_code: 0, cost_usd: 1, wall_s: 100, ci_first_pass: true }),
      // Pressured via the swap leg alone.
      outcome('P2', { launch_mem_free_pct: 50, launch_swap_gb: MEMORY_GUARD.swapBackstopGb + 1, repo: 'phantom', lane: 'devin', merged: true, reverted: true, empty: true, exit_code: 1 }),
      // Unpressured: recorded vitals, no severe leg.
      outcome('U1', { launch_mem_free_pct: 80, launch_swap_gb: 4, repo: 'phantom', lane: 'claude', merged: false, empty: false, exit_code: 0 }),
      // Unpressured with only the free reading recorded.
      outcome('U2', { launch_mem_free_pct: 40, launch_swap_gb: null, repo: 'lexicon', lane: 'codex', merged: true, empty: true, exit_code: 137 }),
      // Unrecorded: both vitals null — a batch member, a vitals-less dialect, a never-launched job.
      outcome('N1', { repo: 'phantom', lane: 'claude', merged: true }),
      outcome('N2', { launch_mem_free_pct: null, launch_swap_gb: null, repo: 'phantom', lane: 'claude', merged: false }),
    ]);
    expect(result.unrecorded).toBe(2);
    expect(result.pressured).toMatchObject({
      cohort: 'pressured', jobs: 2, resolved: 2, held: 1, reverted: 1,
      merge_rate: 0.5, ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1, wall_known: 1, wall_s_mean: 100,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      exit_known: 2, exit_nonzero: 1,
      free_known: 2, swap_known: 2, swap_over: 1,
      repos_known: 1, lanes_known: 2,
    });
    expect(result.unpressured).toMatchObject({
      cohort: 'unpressured', jobs: 2, resolved: 2, held: 1, reverted: 0,
      merge_rate: 0.5, ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null, wall_known: 0, wall_s_mean: null,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      exit_known: 2, exit_nonzero: 1,
      free_known: 2, swap_known: 1, swap_over: 0,
      repos_known: 2, lanes_known: 2,
    });
  });

  it('keeps every rate and mean null on a zero denominator — unknown never becomes zero', () => {
    const result = foldLaunchPressureOutcomes([outcome('U1', { launch_mem_free_pct: 70, launch_swap_gb: 1 })]);
    expect(result.pressured.jobs).toBe(0);
    expect(result.unpressured).toMatchObject({
      jobs: 1, resolved: 0, held: 0, reverted: 0,
      merge_rate: null, ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null, wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      exit_known: 0, exit_nonzero: 0,
      free_known: 1, swap_known: 1, swap_over: 0, repos_known: 0, lanes_known: 1,
    });
    expect(result.unrecorded).toBe(0);
  });
});

describe('launchPressureSignals', () => {
  it('fires merge_gap only when both cohorts are deep enough and the gap is material', () => {
    const deep = { resolved: LAUNCH_PRESSURE_MIN_RESOLVED, merge_rate: 0.5 };
    const clean = { resolved: LAUNCH_PRESSURE_MIN_RESOLVED, merge_rate: 1 };
    expect(launchPressureSignals(cohorts(deep, clean)).merge_gap).toBe(true);
    // Exactly at the gap boundary still fires; one resolved verdict short never does.
    expect(launchPressureSignals(cohorts(
      { resolved: LAUNCH_PRESSURE_MIN_RESOLVED, merge_rate: 0.75 },
      { resolved: LAUNCH_PRESSURE_MIN_RESOLVED, merge_rate: 1 },
    )).merge_gap).toBe(true);
    expect(launchPressureSignals(cohorts(
      { ...deep, resolved: LAUNCH_PRESSURE_MIN_RESOLVED - 1 },
      clean,
    )).merge_gap).toBe(false);
    expect(launchPressureSignals(cohorts(
      deep,
      { ...clean, resolved: LAUNCH_PRESSURE_MIN_RESOLVED - 1 },
    )).merge_gap).toBe(false);
    // A sub-gap difference is composition noise, not a signal.
    expect(launchPressureSignals(cohorts(
      { resolved: LAUNCH_PRESSURE_MIN_RESOLVED, merge_rate: 0.8 },
      { resolved: LAUNCH_PRESSURE_MIN_RESOLVED, merge_rate: 1 },
    )).merge_gap).toBe(false);
    expect(LAUNCH_PRESSURE_MERGE_GAP).toBe(0.25);
  });

  it('fires empty_gap only at the recorded floors and material lead', () => {
    const pressured = { empty_known: LAUNCH_PRESSURE_MIN_EMPTY_KNOWN, empty: LAUNCH_PRESSURE_MIN_EMPTY, empty_rate: 0.5 };
    const unpressured = { empty_known: LAUNCH_PRESSURE_MIN_EMPTY_KNOWN, empty: 0, empty_rate: 0 };
    expect(launchPressureSignals(cohorts(pressured, unpressured)).empty_gap).toBe(true);
    // One fewer known verdict, one fewer absolute empty, or a sub-gap lead never fires.
    expect(launchPressureSignals(cohorts(
      { ...pressured, empty_known: LAUNCH_PRESSURE_MIN_EMPTY_KNOWN - 1 },
      unpressured,
    )).empty_gap).toBe(false);
    expect(launchPressureSignals(cohorts(
      { ...pressured, empty: LAUNCH_PRESSURE_MIN_EMPTY - 1, empty_rate: 0.33 },
      unpressured,
    )).empty_gap).toBe(false);
    expect(launchPressureSignals(cohorts(
      { empty_known: LAUNCH_PRESSURE_MIN_EMPTY_KNOWN, empty: LAUNCH_PRESSURE_MIN_EMPTY, empty_rate: 0.4 },
      { empty_known: LAUNCH_PRESSURE_MIN_EMPTY_KNOWN, empty: 2, empty_rate: 0.33 },
    )).empty_gap).toBe(false);
    // The unpressured cohort's empty finishes never count against it.
    expect(launchPressureSignals(cohorts(
      {},
      { empty_known: LAUNCH_PRESSURE_MIN_EMPTY_KNOWN, empty: 6, empty_rate: 1 },
    )).empty_gap).toBe(false);
    expect(LAUNCH_PRESSURE_EMPTY_GAP).toBe(0.25);
  });
});

describe('launchPressureBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'launch-pressure-backlog-'));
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
  const opts = (dir: string, extra: Partial<LaunchPressureBacklogOptions> = {}): LaunchPressureBacklogOptions => ({
    repo: 'ashlrai/phantom', runsDir: dir, ashlarDir: join(home, 'ashlr'), authorityEvidence: [], ...extra,
  });

  /** A pressured launch + claim + finish + merge verdict. */
  const pressuredJob = (job: string, verdict: 'held' | 'closed' | 'reverted', over: Record<string, unknown> = {}): string[] => [
    launch(job, { mem_free_pct: 10, swap_gb: 2, ...over }),
    claim(job),
    finish(job),
    verdict === 'held' ? merged(job) : verdict === 'reverted' ? merged(job, { reverted: true }) : closed(job),
  ];
  /** A clean launch + claim + finish + merge verdict. */
  const cleanJob = (job: string, verdict: 'held' | 'closed' = 'held'): string[] => [
    launch(job, { mem_free_pct: 70, swap_gb: 3 }),
    claim(job),
    finish(job),
    verdict === 'held' ? merged(job) : closed(job),
  ];

  /**
   * The adverse ledger: the pressured cohort resolves 8 verdicts with
   * only 2 held (merge_rate 0.25) against a clean cohort holding all 8
   * (rate 1.0) — the merge-gap bar — and records 4 no-diff finishes of
   * 8 known verdicts (empty_rate 0.5) against 0 of 8 — the empty-gap
   * bar.
   */
  const adverseLedger = (): string[] => {
    const rows: string[] = [];
    for (let i = 1; i <= 8; i++) {
      rows.push(...pressuredJob(`P${i}`, i <= 2 ? 'held' : 'closed', i <= 4 ? {} : { mem_free_pct: 60, swap_gb: 60 }));
    }
    for (let i = 1; i <= 8; i++) rows.push(...cleanJob(`C${i}`));
    // Finish verdicts for the empty-gap leg: pressured empties, clean diffs.
    for (let i = 1; i <= 4; i++) rows.push(J({ event: 'finish', job: `P${i}`, lane: 'claude', wall_s: 90, exit_code: 0, empty: true, diff_files: 0, diff_lines: 0 }));
    for (let i = 1; i <= 4; i++) rows.push(J({ event: 'finish', job: `C${i}`, lane: 'claude', wall_s: 100, exit_code: 0, empty: false, diff_files: 2, diff_lines: 20 }));
    return rows;
  };

  it('emits one item per crossed signal with recorded evidence in the prompt', async () => {
    const dir = await runsDir('runs-hit', adverseLedger());
    const items = await launchPressureBacklogItems(opts(dir));
    expect(items).toHaveLength(2);
    const gap = items.find((i) => i.id.startsWith('launch-pressure-merge-gap-'))!;
    const empty = items.find((i) => i.id.startsWith('launch-pressure-empty-gap-'))!;
    for (const item of items) {
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'launch-pressure-outcomes' });
      expect(validBacklogItem(item)).not.toBeNull();
    }
    expect(gap.title).toContain('host memory pressure');
    expect(gap.prompt).toContain('merge_rate=0.25(8 known)');
    expect(gap.prompt).toContain('merge_rate=1(8 known)');
    expect(gap.prompt).toContain('pressured: jobs=8');
    expect(gap.prompt).toContain('unpressured: jobs=8');
    expect(gap.prompt).toContain('launch_mem_free_pct');
    expect(gap.prompt).toContain('MEMORY_GUARD');
    expect(gap.prompt).toContain('phm router outcomes');
    expect(gap.prompt).toContain('no-change');
    expect(empty.title).toContain('no diff');
    expect(empty.prompt).toContain('empty=0.5(8 known)');
    expect(empty.prompt).toContain('empty=0(8 known)');
  });

  it('emits nothing below the bars, for another repository, or on a missing ledger', async () => {
    // Below every bar: pressured holds 7 of 8 resolved (rate 0.875 vs
    // clean 1.0 — a 0.125 gap under the 0.25 bar) and only 1 empty of
    // 8 known verdicts.
    const mild = await runsDir('runs-mild', [
      ...[1, 2, 3, 4, 5, 6, 7, 8].flatMap((i) => pressuredJob(`M${i}`, i <= 7 ? 'held' : 'closed')),
      ...[1, 2, 3, 4, 5, 6, 7, 8].flatMap((i) => cleanJob(`S${i}`)),
      J({ event: 'finish', job: 'M1', lane: 'claude', wall_s: 90, exit_code: 0, empty: true, diff_files: 0, diff_lines: 0 }),
    ]);
    expect(await launchPressureBacklogItems(opts(mild))).toEqual([]);

    const dir = await runsDir('runs-repo', adverseLedger());
    expect(await launchPressureBacklogItems(opts(dir, { repo: 'ashlrai/other' }))).toEqual([]);
    expect(await launchPressureBacklogItems(opts(dir, { repo: 'AshlrAI/Phantom' }))).toHaveLength(2);

    const empty = await runsDir('runs-empty');
    expect(await launchPressureBacklogItems(opts(empty))).toEqual([]);
    expect(await launchPressureBacklogItems(opts(join(home, 'no-such')))).toEqual([]);
    const notFile = join(home, 'runs-notfile');
    await mkdir(join(notFile, 'metrics', 'jobs.jsonl'), { recursive: true });
    expect(await launchPressureBacklogItems(opts(notFile))).toEqual([]);
  });

  it('honours the item limit and derives stable ids across refreshes', async () => {
    const dir = await runsDir('runs-many', adverseLedger());
    const o = opts(dir);
    const first = await launchPressureBacklogItems(o);
    const second = await launchPressureBacklogItems(o);
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    const limited = await launchPressureBacklogItems(opts(dir, { limit: 1 }));
    expect(limited).toHaveLength(1);
    expect(LAUNCH_PRESSURE_BACKLOG_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('appends launch-pressure items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), adverseLedger().join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const pressureItems = first.items.filter((i) => i.id.startsWith('launch-pressure-'));
    expect(pressureItems).toHaveLength(2);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(pressureItems)).toBe(2);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('launch-pressure-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('launch-pressure-'))).toHaveLength(2);
  });
});
