import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TASK_CHURN_BACKLOG_MAX_ITEMS,
  TASK_CHURN_MIN_ATTEMPTS,
  TASK_CHURN_MIN_DECIDED,
  TASK_CHURN_MIN_REVERTED,
  foldTaskChurnOutcomes,
  taskChurnBacklogItems,
  taskChurnSignals,
  type TaskChurnBacklogOptions,
  type TaskChurnCell,
} from '../src/core/improve/task-churn-backlog.js';
import { foldRouterOutcomes, type RouterOutcome } from '../src/core/router/outcomes.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/**
 * A jobs.jsonl row in the shape dispatchd's metric() writes: claim_identity
 * spreads the launch_precheck attempt identity (task_hash/prompt_hash/
 * base_sha/rebase_hash) onto `claim` rows and the empty gate's
 * `skipped_empty` declines; finish carries the measured verdict, and
 * phase MERGED/CLOSED rows carry the standing merge verdict (reverted:true
 * marks a merge the fleet later undid).
 */
const TH = 'a'.repeat(64);
const TH2 = 'd'.repeat(64);
const TH3 = '0'.repeat(64);
const TH4 = 'f'.repeat(64);
const PH = 'b'.repeat(64);
const BS = 'c'.repeat(40);
const RB = 'e'.repeat(64);
const claim = (job: string, th: string | null = TH, over: Record<string, unknown> = {}): string =>
  J({
    event: 'claim', job, repo: 'phantom', lane: 'claude', tier: 'work', model: 'synthetic-model',
    ...(th === null ? {} : { task_hash: th, prompt_hash: PH, base_sha: BS }),
    ...over,
  });
const skipEmpty = (job: string, th: string | null = TH, over: Record<string, unknown> = {}): string =>
  J({
    event: 'skipped_empty', job, repo: 'phantom', lane: 'claude', reason: 'task_empty_repeat_24h',
    ...(th === null ? {} : { task_hash: th, prompt_hash: PH, base_sha: BS }),
    ...over,
  });
const finish = (job: string, over: Record<string, unknown> = {}): string =>
  J({ event: 'finish', job, lane: 'claude', wall_s: 120, exit_code: 0, empty: false, diff_files: 3, diff_lines: 40, ...over });
const merged = (job: string, over: Record<string, unknown> = {}): string =>
  J({ job, phase: 'MERGED', lane: 'claude', model: 'synthetic-model', tier: 'work', ...over });
const closed = (job: string): string =>
  J({ job, phase: 'CLOSED', lane: 'claude', model: 'synthetic-model', tier: 'work' });

/** One RouterOutcome literal in the fold's own shape for pure-fold tests. */
function outcome(job_id: string, over: Partial<RouterOutcome> = {}): RouterOutcome {
  return {
    schema: 'router.outcome.v1', job_id, lane: 'claude', model: 'synthetic-model', tier: 'work', work_class: null, repo: 'phantom', area: null, batch: null, batch_size: null,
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

const cell = (over: Partial<TaskChurnCell> = {}): TaskChurnCell => ({
  task_hash: TH, attempts: 0, decided: 0, open: 0,
  resolved: 0, held: 0, reverted: 0, closed: 0,
  skipped: 0, deferred: 0, noop: 0,
  empty_known: 0, empty: 0, empty_rate: null,
  ci_first_pass_known: 0, ci_first_pass_rate: null,
  cost_known: 0, cost_usd_mean: null,
  wall_known: 0, wall_s_mean: null,
  lanes_known: 0, repos_known: 0, bases_known: 0,
  jobs: [],
  ...over,
});

describe('attempt-identity fold', () => {
  it('joins the claim and skipped_empty identity digests and keeps the newest recognized value', () => {
    const fold = foldRouterOutcomes([
      claim('J1'),
      skipEmpty('J1', TH2, { prompt_hash: 'f'.repeat(64), base_sha: '9'.repeat(40), rebase_hash: RB }),
      // A later claim under edited prompt fields replaces the standing identity.
      claim('J1', TH, { prompt_hash: '7'.repeat(64), base_sha: '8'.repeat(40) }),
      finish('J1'),
    ].join('\n'));
    const o = fold.outcomes.find(x => x.job_id === 'J1')!;
    expect(o.task_hash).toBe(TH);
    expect(o.prompt_hash).toBe('7'.repeat(64));
    expect(o.base_sha).toBe('8'.repeat(40));
    // The skipped_empty row's rebase_hash survives — the later claim recorded none.
    expect(o.rebase_hash).toBe(RB);
  });

  it('skips malformed identity values and rows that record none', () => {
    const fold = foldRouterOutcomes([
      claim('J1', null),
      // Uppercase, short and non-hex digests are skipped, never recorded raw.
      claim('J1', 'A'.repeat(64), { prompt_hash: 'not-hex', base_sha: 'c'.repeat(39), rebase_hash: 'g'.repeat(64) }),
      // A batch_claim-style row carries no identity spread.
      J({ event: 'batch_claim', job: 'J1', batch: 'RQ-BATCH-PHANTOM-IMP-1', repo: 'phantom', lane: 'claude', tier: 'work', area: 'src/core/improve', model: 'synthetic-model' }),
      finish('J1'),
    ].join('\n'));
    const o = fold.outcomes.find(x => x.job_id === 'J1')!;
    expect(o.task_hash).toBeNull();
    expect(o.prompt_hash).toBeNull();
    expect(o.base_sha).toBeNull();
    expect(o.rebase_hash).toBeNull();
  });
});

describe('foldTaskChurnOutcomes', () => {
  it('groups attempts by task_hash and tallies each cell with honest denominators', () => {
    const cells = foldTaskChurnOutcomes([
      outcome('A1', { task_hash: TH, lane: 'claude', merged: false, empty: false, exit_code: 0, wall_s: 100, cost_usd: 1 }),
      outcome('A2', { task_hash: TH, lane: 'codex', merged: false, empty: true, exit_code: 0, wall_s: 200, cost_usd: 3 }),
      outcome('A3', { task_hash: TH, lane: 'claude', skipped: true, skip_reason: 'task_empty_repeat_24h' }),
      outcome('A4', { task_hash: TH, lane: null }),
      outcome('B1', { task_hash: TH2, merged: true, reverted: true }),
      outcome('B2', { task_hash: TH2, merged: true, reverted: true }),
      outcome('C1', { task_hash: null, lane: 'claude', merged: true }),
    ]);
    expect(cells).toHaveLength(2);
    const a = cells.find(c => c.task_hash === TH)!;
    expect(a.attempts).toBe(4);
    expect(a.decided).toBe(3);   // A4 recorded no verdict — open.
    expect(a.open).toBe(1);
    expect(a.resolved).toBe(2);
    expect(a.closed).toBe(2);
    expect(a.held).toBe(0);
    expect(a.reverted).toBe(0);
    expect(a.skipped).toBe(1);
    expect(a.empty_known).toBe(2);
    expect(a.empty).toBe(1);
    expect(a.empty_rate).toBe(0.5);
    expect(a.wall_known).toBe(2);
    expect(a.wall_s_mean).toBe(150);
    expect(a.cost_known).toBe(2);
    expect(a.cost_usd_mean).toBe(2);
    expect(a.lanes_known).toBe(2);
    expect(a.repos_known).toBe(1);
    expect(a.bases_known).toBe(0);
    expect(a.jobs).toEqual(['A1', 'A2', 'A3', 'A4']);
    const b = cells.find(c => c.task_hash === TH2)!;
    expect(b.attempts).toBe(2);
    expect(b.resolved).toBe(2);
    expect(b.reverted).toBe(2);
    expect(b.held).toBe(0);
    expect(b.closed).toBe(0);
  });

  it('keeps every rate and mean null on a zero denominator — unknown never becomes zero', () => {
    const [c] = foldTaskChurnOutcomes([outcome('X1', { task_hash: TH })]);
    expect(c.attempts).toBe(1);
    expect(c.decided).toBe(0);
    expect(c.open).toBe(1);
    expect(c.ci_first_pass_rate).toBeNull();
    expect(c.cost_usd_mean).toBeNull();
    expect(c.wall_s_mean).toBeNull();
    expect(c.empty_rate).toBeNull();
  });

  it('caps the quoted job ids and sorts deepest churn first', () => {
    const outcomes = [
      ...Array.from({ length: 10 }, (_, i) => outcome(`J${i}`, { task_hash: TH })),
      outcome('K1', { task_hash: TH2, merged: false }),
      outcome('K2', { task_hash: TH2, merged: false }),
    ];
    const cells = foldTaskChurnOutcomes(outcomes);
    expect(cells[0]!.task_hash).toBe(TH);
    expect(cells[0]!.attempts).toBe(10);
    expect(cells[0]!.jobs).toHaveLength(8);
    expect(cells[1]!.task_hash).toBe(TH2);
  });
});

describe('taskChurnSignals', () => {
  it('fires unresolved only at the recurring-and-never-landed bar', () => {
    expect(taskChurnSignals(cell({ attempts: TASK_CHURN_MIN_ATTEMPTS, decided: TASK_CHURN_MIN_DECIDED }))).toEqual(['unresolved']);
    // Below the attempt or decided bars: thin evidence never queues work.
    expect(taskChurnSignals(cell({ attempts: TASK_CHURN_MIN_ATTEMPTS - 1, decided: TASK_CHURN_MIN_DECIDED }))).toEqual([]);
    expect(taskChurnSignals(cell({ attempts: TASK_CHURN_MIN_ATTEMPTS, decided: TASK_CHURN_MIN_DECIDED - 1 }))).toEqual([]);
    // A held merge or a standing revert means work landed — no unresolved signal.
    expect(taskChurnSignals(cell({ attempts: 5, decided: 4, held: 1 }))).toEqual([]);
    expect(taskChurnSignals(cell({ attempts: 5, decided: 4, reverted: 1 }))).toEqual([]);
  });

  it('fires reverted only at the recurring-revert bar with nothing held', () => {
    expect(taskChurnSignals(cell({ attempts: 3, decided: 3, reverted: TASK_CHURN_MIN_REVERTED }))).toEqual(['reverted']);
    expect(taskChurnSignals(cell({ attempts: 3, decided: 3, reverted: TASK_CHURN_MIN_REVERTED - 1 }))).toEqual([]);
    expect(taskChurnSignals(cell({ attempts: 3, decided: 3, reverted: 3, held: 1 }))).toEqual([]);
    // The two bars are mutually exclusive: a reverted cell never also reads unresolved.
    expect(taskChurnSignals(cell({ attempts: 5, decided: 5, reverted: 3 })).includes('unresolved')).toBe(false);
  });
});

describe('taskChurnBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'task-churn-backlog-'));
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
  const opts = (dir: string, extra: Partial<TaskChurnBacklogOptions> = {}): TaskChurnBacklogOptions => ({
    repo: 'ashlrai/phantom', runsDir: dir, ashlarDir: join(home, 'ashlr'), authorityEvidence: [], ...extra,
  });

  /**
   * The adverse ledger: task TH attempted 4 times and closed unmerged each
   * time (unresolved churn); task TH2 attempted 3 times, every merge reverted
   * (revert churn); task PH healthy — one held merge; task BH four open
   * attempts with no recorded verdict; plus identity-less work that joins no cell.
   */
  const adverseLedger = (): string[] => {
    const rows: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const job = `U${i}`;
      rows.push(claim(job, TH), finish(job), closed(job));
    }
    for (let i = 1; i <= 3; i++) {
      const job = `V${i}`;
      // V3 ran on codex: every lane-carrying row agrees so the standing lane stays codex.
      const lane = i === 3 ? 'codex' : 'claude';
      rows.push(claim(job, TH2, { lane }), finish(job, { lane }), merged(job, { reverted: true, lane }));
    }
    rows.push(claim('H1', TH3), finish('H1'), merged('H1'));
    for (let i = 1; i <= 4; i++) rows.push(claim(`O${i}`, TH4));
    // Identity-less work: a batch member and a plain claim join no cell.
    rows.push(
      J({ event: 'batch_claim', job: 'M1', batch: 'RQ-BATCH-PHANTOM-IMP-1', repo: 'phantom', lane: 'claude', tier: 'work', area: 'src/core/improve', model: 'synthetic-model' }),
      J({ event: 'claim', job: 'S1', repo: 'phantom', lane: 'claude', tier: 'work', model: 'synthetic-model' }),
      finish('S1'), closed('S1'),
    );
    return rows;
  };

  it('emits one item per adverse task cell with recorded evidence in the prompt', async () => {
    const dir = await runsDir('runs-hit', adverseLedger());
    const items = await taskChurnBacklogItems(opts(dir));
    expect(items).toHaveLength(2);
    const unresolved = items.find((i) => i.id.startsWith('task-churn-unresolved-'))!;
    const reverted = items.find((i) => i.id.startsWith('task-churn-reverted-'))!;
    expect(unresolved).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'task-churn-outcomes' });
    expect(reverted).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'task-churn-outcomes' });
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
    expect(unresolved!.title).toContain(TH.slice(0, 12));
    expect(unresolved!.prompt).toContain('attempts=4');
    expect(unresolved!.prompt).toContain('decided=4');
    expect(unresolved!.prompt).toContain('closed=4');
    expect(unresolved!.prompt).toContain('U1');
    expect(unresolved!.prompt).toContain('task_hash');
    expect(unresolved!.prompt).toContain('phm router outcomes');
    expect(unresolved!.prompt).toContain('no-change');
    expect(reverted!.title).toContain(TH2.slice(0, 12));
    expect(reverted!.prompt).toContain('reverted=3');
    expect(reverted!.prompt).toContain('attempts=3');
    expect(reverted!.prompt).toContain('lanes=2');
    // The healthy task, the open attempts and the identity-less work produce nothing.
    expect(items.some((i) => i.prompt.includes('H1') || i.prompt.includes('O1') || i.prompt.includes('S1') || i.prompt.includes('M1'))).toBe(false);
  });

  it('emits a declined-attempt churn cell when skips carry the identity', async () => {
    // The empty gate declines before any claim: a skipped_empty row is the
    // job's only receipt, so the standing verdict stays skipped — four
    // declined attempts of one task is churn evidence too.
    const rows: string[] = [];
    for (let i = 1; i <= 4; i++) rows.push(skipEmpty(`D${i}`, TH));
    const dir = await runsDir('runs-skip', rows);
    const items = await taskChurnBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.id.startsWith('task-churn-unresolved-')).toBe(true);
    expect(items[0]!.prompt).toContain('skipped=4');
    expect(items[0]!.prompt).toContain('decided=4');
  });

  it('emits nothing below the bars, for another repository, or on a missing ledger', async () => {
    // Below every bar: 3 closed attempts of one task (under the attempt bar),
    // 4 attempts with only 2 decided, and a healthy held merge.
    const mild = await runsDir('runs-mild', [
      ...[1, 2, 3].flatMap((i) => [claim(`M${i}`, TH), finish(`M${i}`), closed(`M${i}`)]),
      ...[1, 2, 3, 4].flatMap((i) => [claim(`N${i}`, TH2), i <= 2 ? finish(`N${i}`) : null, i <= 2 ? closed(`N${i}`) : null].filter((r): r is string => r !== null)),
      claim('H1', TH3), finish('H1'), merged('H1'),
    ]);
    expect(await taskChurnBacklogItems(opts(mild))).toEqual([]);

    const dir = await runsDir('runs-repo', adverseLedger());
    expect(await taskChurnBacklogItems(opts(dir, { repo: 'ashlrai/other' }))).toEqual([]);
    expect(await taskChurnBacklogItems(opts(dir, { repo: 'AshlrAI/Phantom' }))).toHaveLength(2);

    const empty = await runsDir('runs-empty');
    expect(await taskChurnBacklogItems(opts(empty))).toEqual([]);
    expect(await taskChurnBacklogItems(opts(join(home, 'no-such')))).toEqual([]);
    const notFile = join(home, 'runs-notfile');
    await mkdir(join(notFile, 'metrics', 'jobs.jsonl'), { recursive: true });
    expect(await taskChurnBacklogItems(opts(notFile))).toEqual([]);
  });

  it('honours the item limit and derives stable ids across refreshes', async () => {
    const dir = await runsDir('runs-many', adverseLedger());
    const o = opts(dir);
    const first = await taskChurnBacklogItems(o);
    const second = await taskChurnBacklogItems(o);
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    const limited = await taskChurnBacklogItems(opts(dir, { limit: 1 }));
    expect(limited).toHaveLength(1);
    expect(TASK_CHURN_BACKLOG_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('appends task-churn items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), adverseLedger().join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const churnItems = first.items.filter((i) => i.id.startsWith('task-churn-'));
    expect(churnItems).toHaveLength(2);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(churnItems)).toBe(2);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('task-churn-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('task-churn-'))).toHaveLength(2);
  });
});
