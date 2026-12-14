import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BATCH_AREA_BACKLOG_MAX_ITEMS,
  BATCH_AREA_EMPTY_MIN_KNOWN,
  BATCH_AREA_MAX_CELLS,
  BATCH_AREA_MAX_EXAMPLES,
  BATCH_AREA_MIN_EMPTY,
  BATCH_AREA_MIN_RESOLVED,
  BATCH_AREA_MIN_REVERTED,
  batchAreaBacklogItems,
  batchAreaSignals,
  foldBatchAreaJobExamples,
  foldBatchAreaOutcomes,
  type BatchAreaBacklogOptions,
  type BatchAreaOutcomeTally,
} from '../src/core/improve/batch-area-backlog.js';
import { foldRouterOutcomes, type RouterOutcome } from '../src/core/router/outcomes.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/**
 * A jobs.jsonl row in the shape dispatchd's metric() writes: batch_claim
 * stamps the shared batch's area on every member, claim records none,
 * finish carries the member's recorded empty verdict, task_outcome the
 * member's end-of-session word, and phase MERGED/CLOSED the standing
 * merge verdict (reverted:true marks a merge the fleet later undid).
 */
const batchClaim = (job: string, area: string, batch = 'RQ-BATCH-PHANTOM-IMP-1'): string =>
  J({ event: 'batch_claim', job, batch, repo: 'phantom', lane: 'claude', tier: 'work', area, model: 'synthetic-model' });
const soloClaim = (job: string): string =>
  J({ event: 'claim', job, repo: 'phantom', lane: 'claude', tier: 'work', model: 'synthetic-model' });
const finish = (job: string, empty: boolean, over: Record<string, unknown> = {}): string =>
  J({ event: 'finish', job, lane: 'claude', wall_s: 120, exit_code: 0, empty, diff_files: empty ? 0 : 3, diff_lines: empty ? 0 : 40, ...over });
const taskOutcome = (job: string, outcome: string, batch = 'RQ-BATCH-PHANTOM-IMP-1'): string =>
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

const cell = (over: Partial<BatchAreaOutcomeTally> = {}): BatchAreaOutcomeTally => ({
  area: 'src/core/improve', jobs: 0, resolved: 0, held: 0, reverted: 0,
  merge_rate: null, ci_first_pass_known: 0, ci_first_pass_rate: null,
  cost_known: 0, cost_usd_mean: null, wall_known: 0, wall_s_mean: null,
  empty_known: 0, empty: 0, empty_rate: null,
  task_known: 0, task_done: 0, task_skipped: 0, task_failed: 0, task_deferred: 0, task_unreported: 0,
  ...over,
});

describe('batch-area fold', () => {
  it('folds the batch_claim area onto member outcomes and clears it on a later solo claim', () => {
    const fold = foldRouterOutcomes([
      batchClaim('E1', 'src/core/improve'),
      finish('E1', true),
      taskOutcome('E1', 'done'),
      merged('E1'),
      // Re-batched under a different area: the newest claim stands.
      batchClaim('E2', 'src/core/improve'),
      batchClaim('E2', 'test/fixtures', 'RQ-BATCH-PHANTOM-TST-2'),
      finish('E2', false),
      // A member released back to solo: the solo claim records no area and clears it.
      batchClaim('E3', 'docs/guide'),
      soloClaim('E3'),
      finish('E3', true),
      // A malformed area label validates to null, never recorded raw.
      batchClaim('E4', 'bad area with spaces'),
      finish('E4', true),
      // Non-claim rows never touch the standing label.
      batchClaim('E5', 'family:PHX'),
      finish('E5', false),
      taskOutcome('E5', 'skipped'),
      closed('E5'),
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('E1')?.area).toBe('src/core/improve');
    expect(byId.get('E1')?.empty).toBe(true);
    expect(byId.get('E1')?.task_outcome).toBe('done');
    expect(byId.get('E1')?.merged).toBe(true);
    expect(byId.get('E2')?.area).toBe('test/fixtures');
    expect(byId.get('E3')?.area).toBeNull();
    expect(byId.get('E4')?.area).toBeNull();
    expect(byId.get('E5')?.area).toBe('family:PHX');
    expect(byId.get('E5')?.task_outcome).toBe('skipped');
    expect(byId.get('E5')?.merged).toBe(false);
  });
});

describe('foldBatchAreaOutcomes', () => {
  it('tallies per recorded area with honest denominators and excludes unlabeled outcomes', () => {
    const cells = foldBatchAreaOutcomes([
      outcome('A1', { area: 'src/core/improve', merged: true, reverted: null, empty: true, task_outcome: 'done', cost_usd: 1, wall_s: 100, ci_first_pass: true }),
      outcome('A2', { area: 'src/core/improve', merged: true, reverted: true, empty: true, task_outcome: 'failed', cost_usd: 2, wall_s: 200, ci_first_pass: false }),
      outcome('A3', { area: 'src/core/improve', merged: false, empty: false, task_outcome: 'deferred' }),
      outcome('A4', { area: 'src/core/improve', merged: null, empty: null, task_outcome: null }),
      outcome('B1', { area: 'test/fixtures', merged: true, empty: false, task_outcome: 'unreported' }),
      // No recorded area: joins no cell — the untallied remainder stays unknown.
      outcome('C1', { area: null, merged: true, empty: true }),
      // An unrecognized task_outcome word counts in jobs but not task_known.
      outcome('A5', { area: 'src/core/improve', task_outcome: 'exploded' }),
    ]);
    expect(cells.map((c) => c.area)).toEqual(['src/core/improve', 'test/fixtures']);
    const a = cells[0]!;
    expect(a).toMatchObject({
      jobs: 5, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 150,
      empty_known: 3, empty: 2, empty_rate: 0.666667,
      task_known: 3, task_done: 1, task_skipped: 0, task_failed: 1, task_deferred: 1, task_unreported: 0,
    });
    const b = cells[1]!;
    expect(b).toMatchObject({ jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1, empty_known: 1, empty: 0, task_known: 1, task_unreported: 1 });
  });

  it('keeps every rate and mean null on a zero denominator — unknown never becomes zero', () => {
    const [c] = foldBatchAreaOutcomes([outcome('A1', { area: 'docs/guide' })]);
    expect(c).toMatchObject({
      jobs: 1, resolved: 0, held: 0, reverted: 0,
      merge_rate: null, ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null, wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null, task_known: 0,
    });
  });

  it('sorts by jobs descending then area and caps at BATCH_AREA_MAX_CELLS', () => {
    const outcomes = [
      ...Array.from({ length: 70 }, (_, i) => outcome(`z-${i}`, { area: `area-z-${String(i).padStart(3, '0')}` })),
      ...Array.from({ length: 3 }, (_, i) => outcome(`a-${i}`, { area: 'area-a' })),
    ];
    const cells = foldBatchAreaOutcomes(outcomes);
    expect(cells).toHaveLength(BATCH_AREA_MAX_CELLS);
    // 'area-a' has the most jobs, so it leads; the 1-job cells follow in area order.
    expect(cells[0]).toMatchObject({ area: 'area-a', jobs: 3 });
    expect(cells[1]).toMatchObject({ area: 'area-z-000', jobs: 1 });
    expect(cells[63]).toMatchObject({ area: 'area-z-062', jobs: 1 });
    // The cap keeps the largest cells: the tail of the 1-job vocabulary is cut.
    expect(cells.some((c) => c.area === 'area-z-069')).toBe(false);
    expect(cells.some((c) => c.area === 'area-z-063')).toBe(false);
  });
});

describe('batchAreaSignals', () => {
  it('fires empty only at the recurring-and-majority bar', () => {
    expect(batchAreaSignals(cell({ empty_known: BATCH_AREA_EMPTY_MIN_KNOWN, empty: BATCH_AREA_MIN_EMPTY })).empty).toBe(true);
    // One fewer known verdict or one fewer empty never fires.
    expect(batchAreaSignals(cell({ empty_known: BATCH_AREA_EMPTY_MIN_KNOWN - 1, empty: BATCH_AREA_MIN_EMPTY })).empty).toBe(false);
    expect(batchAreaSignals(cell({ empty_known: BATCH_AREA_EMPTY_MIN_KNOWN, empty: BATCH_AREA_MIN_EMPTY - 1 })).empty).toBe(false);
    // Empties below half the known verdicts are attrition, not a pattern.
    expect(batchAreaSignals(cell({ empty_known: 8, empty: 3 })).empty).toBe(false);
    expect(batchAreaSignals(cell({ empty_known: 0, empty: 0 })).empty).toBe(false);
  });

  it('fires reverted only at the recurring-and-material bar', () => {
    expect(batchAreaSignals(cell({ resolved: BATCH_AREA_MIN_RESOLVED, reverted: BATCH_AREA_MIN_REVERTED })).reverted).toBe(true);
    expect(batchAreaSignals(cell({ resolved: BATCH_AREA_MIN_RESOLVED - 1, reverted: BATCH_AREA_MIN_REVERTED })).reverted).toBe(false);
    expect(batchAreaSignals(cell({ resolved: BATCH_AREA_MIN_RESOLVED, reverted: BATCH_AREA_MIN_REVERTED - 1 })).reverted).toBe(false);
    // Reverts below a third of resolved verdicts are ordinary attrition.
    expect(batchAreaSignals(cell({ resolved: 9, reverted: 2 })).reverted).toBe(false);
    expect(batchAreaSignals(cell({ resolved: 6, reverted: 1 })).reverted).toBe(false);
  });
});

describe('foldBatchAreaJobExamples', () => {
  it('collects each signal\'s adverse job_ids per area and excludes unlabeled work', () => {
    const examples = foldBatchAreaJobExamples([
      // No-diff finishes in src/core/improve.
      outcome('E1', { area: 'src/core/improve', empty: true }),
      outcome('E2', { area: 'src/core/improve', empty: true, merged: true }),
      outcome('E3', { area: 'src/core/improve', empty: false }),
      outcome('E4', { area: 'src/core/improve', empty: null }),
      // Merged-then-reverted in test/fixtures.
      outcome('R1', { area: 'test/fixtures', merged: true, reverted: true }),
      outcome('R2', { area: 'test/fixtures', merged: true, reverted: null }),
      outcome('R3', { area: 'test/fixtures', merged: false, reverted: true }),
      outcome('R4', { area: 'test/fixtures', merged: null, reverted: true }),
      // A job can be both an empty finish and a reverted merge.
      outcome('X1', { area: 'docs/guide', empty: true, merged: true, reverted: true }),
      // Unlabeled solo work joins no list.
      outcome('S1', { area: null, empty: true, merged: true, reverted: true }),
    ]);
    expect(examples.get('src/core/improve')).toEqual({ empty: ['E1', 'E2'], reverted: [] });
    expect(examples.get('test/fixtures')).toEqual({ empty: [], reverted: ['R1'] });
    expect(examples.get('docs/guide')).toEqual({ empty: ['X1'], reverted: ['X1'] });
    expect(examples.has('')).toBe(false);
    expect([...examples.keys()].sort()).toEqual(['docs/guide', 'src/core/improve', 'test/fixtures']);
  });

  it('caps each list at BATCH_AREA_MAX_EXAMPLES in first-seen order', () => {
    const outcomes = Array.from({ length: BATCH_AREA_MAX_EXAMPLES + 2 }, (_, i) =>
      outcome(`J${i + 1}`, { area: 'src/core/improve', empty: true }));
    const ex = foldBatchAreaJobExamples(outcomes).get('src/core/improve')!;
    expect(ex.empty).toHaveLength(BATCH_AREA_MAX_EXAMPLES);
    expect(ex.empty).toEqual(['J1', 'J2', 'J3']);
  });

  it('never quotes an unsafe-shaped job_id but still counts it in the tallies', () => {
    const examples = foldBatchAreaJobExamples([
      outcome('bad id with spaces', { area: 'src/core/improve', empty: true }),
      outcome('ok-id_2.3', { area: 'src/core/improve', empty: true }),
      outcome('also/bad', { area: 'src/core/improve', empty: true }),
    ]);
    // Only the safe-shaped id is named; the unsafe ones still count in
    // the cell tallies the prompt quotes beside the pointers.
    expect(examples.get('src/core/improve')).toEqual({ empty: ['ok-id_2.3'], reverted: [] });
    const [cell] = foldBatchAreaOutcomes([
      outcome('bad id with spaces', { area: 'src/core/improve', empty: true }),
      outcome('ok-id_2.3', { area: 'src/core/improve', empty: true }),
      outcome('also/bad', { area: 'src/core/improve', empty: true }),
    ]);
    expect(cell).toMatchObject({ jobs: 3, empty: 3 });
  });

  it('never quotes a repeated job_id twice', () => {
    const dup = foldBatchAreaJobExamples([
      outcome('D1', { area: 'a', empty: true, merged: true, reverted: true }),
      outcome('D1', { area: 'a', empty: true }),
    ]).get('a')!;
    expect(dup.empty).toEqual(['D1']);
    expect(dup.reverted).toEqual(['D1']);
  });
});

describe('batchAreaBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'batch-area-backlog-'));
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
  const opts = (dir: string, extra: Partial<BatchAreaBacklogOptions> = {}): BatchAreaBacklogOptions => ({
    repo: 'ashlrai/phantom', runsDir: dir, ashlarDir: join(home, 'ashlr'), authorityEvidence: [], ...extra,
  });

  /** The adverse ledger: an empty-majority area, a revert-heavy area, a healthy area and unlabeled solo work. */
  const adverseLedger = (): string[] => {
    const rows: string[] = [];
    // src/core/improve: 4 members, 3 recorded no-diff finishes — the empty bar.
    for (const [i, empty] of [true, true, true, false].entries()) {
      const job = `E${i + 1}`;
      rows.push(batchClaim(job, 'src/core/improve'), finish(job, empty), taskOutcome(job, i === 3 ? 'done' : 'failed'), merged(job));
    }
    // test/fixtures: 6 members, 2 standing reverts of 6 resolved — the reverted bar.
    for (const [i, verdict] of ['reverted', 'reverted', 'held', 'held', 'held', 'closed'].entries()) {
      const job = `R${i + 1}`;
      rows.push(batchClaim(job, 'test/fixtures', 'RQ-BATCH-PHANTOM-TST-9'), finish(job, false));
      rows.push(verdict === 'reverted' ? merged(job, { reverted: true }) : verdict === 'held' ? merged(job) : closed(job));
      rows.push(taskOutcome(job, 'done', 'RQ-BATCH-PHANTOM-TST-9'));
    }
    // docs/guide: 6 held merges, no empty finishes — healthy, never an item.
    for (let i = 1; i <= 6; i++) {
      const job = `H${i}`;
      rows.push(batchClaim(job, 'docs/guide', 'RQ-BATCH-PHANTOM-DOC-3'), finish(job, false), taskOutcome(job, 'done', 'RQ-BATCH-PHANTOM-DOC-3'), merged(job));
    }
    // Solo claims record no area: their empty finishes join no cell.
    for (let i = 1; i <= 6; i++) {
      const job = `S${i}`;
      rows.push(soloClaim(job), finish(job, true), merged(job, { reverted: true }));
    }
    return rows;
  };

  it('emits one item per adverse area cell with recorded evidence in the prompt', async () => {
    const dir = await runsDir('runs-hit', adverseLedger());
    const items = await batchAreaBacklogItems(opts(dir));
    expect(items).toHaveLength(2);
    const empty = items.find((i) => i.id.startsWith('batch-area-empty-'))!;
    const reverted = items.find((i) => i.id.startsWith('batch-area-reverted-'))!;
    expect(empty).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'batch-area-outcomes' });
    expect(reverted).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'batch-area-outcomes' });
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
    expect(empty!.title).toContain('src/core/improve');
    expect(empty!.prompt).toContain('no-diff');
    expect(empty!.prompt).toContain('empty=0.75(4 known)');
    expect(empty!.prompt).toContain('jobs=4');
    expect(empty!.prompt).toContain('task_outcome=done:1,skipped:0,failed:3,deferred:0,unreported:0(4 known)');
    expect(empty!.prompt).toContain('batch_claim');
    expect(empty!.prompt).toContain('phm router outcomes');
    expect(empty!.prompt).toContain('no-change');
    // The prompt quotes the recorded adverse job ids as ledger pointers.
    expect(empty!.prompt).toContain('Recorded adverse job ids: E1, E2, E3');
    expect(empty!.prompt).toContain('grep metrics/jobs.jsonl');
    expect(reverted!.title).toContain('test/fixtures');
    expect(reverted!.prompt).toContain('reverted');
    expect(reverted!.prompt).toContain('resolved=6');
    expect(reverted!.prompt).toContain('reverted=2');
    expect(reverted!.prompt).toContain('merge_rate=0.5(6 known)');
    expect(reverted!.prompt).toContain('Recorded adverse job ids: R1, R2');
    // The healthy area and the unlabeled solo cohort produce nothing.
    expect(items.some((i) => i.prompt.includes('docs/guide'))).toBe(false);
    expect(items.some((i) => i.prompt.includes('S1') || i.prompt.includes('solo'))).toBe(false);
  });

  it('emits nothing below the bars, for another repository, or on a missing ledger', async () => {
    // Below every bar: 2 empty of 4 known, 1 revert of 6 resolved.
    const mild = await runsDir('runs-mild', [
      ...[1, 2, 3, 4].flatMap((i) => [
        batchClaim(`M${i}`, 'src/core/improve'), finish(`M${i}`, i <= 2), merged(`M${i}`),
      ]),
      ...[1, 2, 3, 4, 5, 6].flatMap((i) => [
        batchClaim(`N${i}`, 'test/fixtures', 'RQ-BATCH-PHANTOM-TST-9'), finish(`N${i}`, false),
        i === 1 ? merged(`N${i}`, { reverted: true }) : merged(`N${i}`),
      ]),
    ]);
    expect(await batchAreaBacklogItems(opts(mild))).toEqual([]);

    const dir = await runsDir('runs-repo', adverseLedger());
    expect(await batchAreaBacklogItems(opts(dir, { repo: 'ashlrai/other' }))).toEqual([]);
    expect(await batchAreaBacklogItems(opts(dir, { repo: 'AshlrAI/Phantom' }))).toHaveLength(2);

    const empty = await runsDir('runs-empty');
    expect(await batchAreaBacklogItems(opts(empty))).toEqual([]);
    expect(await batchAreaBacklogItems(opts(join(home, 'no-such')))).toEqual([]);
    const notFile = join(home, 'runs-notfile');
    await mkdir(join(notFile, 'metrics', 'jobs.jsonl'), { recursive: true });
    expect(await batchAreaBacklogItems(opts(notFile))).toEqual([]);
  });

  it('honours the item limit and derives stable ids across refreshes', async () => {
    const dir = await runsDir('runs-many', adverseLedger());
    const o = opts(dir);
    const first = await batchAreaBacklogItems(o);
    const second = await batchAreaBacklogItems(o);
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    const limited = await batchAreaBacklogItems(opts(dir, { limit: 1 }));
    expect(limited).toHaveLength(1);
    expect(BATCH_AREA_BACKLOG_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('appends batch-area items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), adverseLedger().join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const areaItems = first.items.filter((i) => i.id.startsWith('batch-area-'));
    expect(areaItems).toHaveLength(2);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(areaItems)).toBe(2);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('batch-area-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('batch-area-'))).toHaveLength(2);
  });
});
