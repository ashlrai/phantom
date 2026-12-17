import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MERGE_QUEUE_BLOCK_MAX_ITEMS,
  MERGE_QUEUE_BLOCK_MIN_JOBS,
  MERGE_QUEUE_BLOCK_MIN_RESOLVED,
  mergeQueueBlockBacklogItems,
  mergeQueueBlockSignals,
  type MergeQueueBlockItemsOptions,
} from '../src/core/improve/merge-queue-block-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import type { MergeQueueReasonOutcomeTally } from '../src/core/router/merge-queue-reason-outcomes.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const TS = '2026-11-20T00:00:00Z';
const REPO = 'ashlrai/phantom';
const OTHER_REPO = 'ashlrai/lexicon';

/**
 * jobs.jsonl rows for one job: a launch row recording the target repo
 * (bare fleet name — dispatchd's repo-cell vocabulary) and either the
 * publish station's `pr` class row (a standing PR claim with no merge
 * verdict — merged stays null, unknown never counts) or the outcomes
 * reconciler's terminal verdict row carrying prUrl + outcome, which
 * establishes the same claim and resolves merged true/false.
 * `reverted` rides the verdict row — the fold's own revert evidence.
 */
function jobRows(job: string, repoName: string, pr: number, verdict: 'MERGED' | 'CLOSED' | null, reverted = false): string[] {
  const url = `https://github.com/ashlrai/${repoName}/pull/${pr}`;
  const rows = [J({ event: 'launch', job, repo: repoName, lane: 'devin', tier: 'work', model: 'swe-2-max', ts: TS })];
  if (verdict === null) {
    rows.push(J({ event: 'publish', job, lane: 'devin', class: 'pr', url, ts: TS }));
  } else {
    rows.push(J({
      event: 'publish', source: 'metrics-outcomes-reconciler', jobId: job, prUrl: url, outcome: verdict,
      ...(verdict === 'MERGED' ? { mergedAt: TS } : { closedAt: TS }), ts: TS,
      ...(reverted ? { reverted: true } : {}),
    }));
  }
  return rows;
}

/** merge-events.jsonl rows: a `blocked` row records the queue's reason; a `queued` row gives the PR queue evidence with no block. */
const blockedRow = (repo: string, pr: number, reason: string): string =>
  J({ repo, pr, type: 'blocked', reason, at: TS });
const queuedRow = (repo: string, pr: number): string =>
  J({ repo, pr, type: 'queued', at: TS });

interface JobSpec {
  verdict: 'MERGED' | 'CLOSED' | null;
  reverted?: boolean;
}

let prSeq = 600;
/**
 * One cohort of jobs on `repoName`: every job claims pull/<n> and its
 * merge-events row records `reason` as a blocked blocker ('queued'
 * alone when reason is null — the queue-observed unblocked baseline).
 * Returns the jobs.jsonl and merge-events.jsonl line sets.
 */
function cohort(prefix: string, repoName: string, reason: string | null, specs: JobSpec[]): { jobs: string[]; events: string[] } {
  const jobs: string[] = [];
  const events: string[] = [];
  specs.forEach((spec, i) => {
    const job = `${prefix}-${i}`;
    const pr = prSeq++;
    jobs.push(...jobRows(job, repoName, pr, spec.verdict, spec.reverted === true));
    events.push(reason === null ? queuedRow(`ashlrai/${repoName}`, pr) : blockedRow(`ashlrai/${repoName}`, pr, reason));
  });
  return { jobs, events };
}

describe('mergeQueueBlockBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'mq-block-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function runsDir(name: string, jobs?: string[], events?: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (jobs !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), jobs.join('\n') + '\n');
    if (events !== undefined) await writeFile(join(dir, 'metrics', 'merge-events.jsonl'), events.join('\n') + '\n');
    return dir;
  }
  const ashlar = (): string => join(home, 'ashlr');
  const opts = (dir: string, extra: Partial<MergeQueueBlockItemsOptions> = {}): MergeQueueBlockItemsOptions => ({
    repo: REPO, runsDir: dir, ashlarDir: ashlar(), authorityEvidence: [], ...extra,
  });

  /** The healthy unblocked baseline: 8 resolved, 6 held — merge_rate 0.750. */
  const baselineSpecs = (): JobSpec[] => [
    ...Array.from({ length: 6 }, (): JobSpec => ({ verdict: 'MERGED' })),
    ...Array.from({ length: 2 }, (): JobSpec => ({ verdict: 'CLOSED' })),
  ];

  it('emits one item for a blocker cohort whose held-merge rate trails the unblocked cohort', async () => {
    // 'review'-blocked cohort: 8 jobs, 6 resolved — 2 held, 4 closed
    // unmerged — merge_rate 0.333 vs the baseline's 0.750: gap ~0.417.
    // Two jobs carry no verdict at all (merged:null — unknown, never
    // counted). A healthy 'queue'-blocked cohort and a too-small
    // 'conflict' cohort ride the same window and must stay silent.
    const review = cohort('rv', 'phantom', 'review', [
      { verdict: 'MERGED' }, { verdict: 'MERGED' },
      { verdict: 'CLOSED' }, { verdict: 'CLOSED' }, { verdict: 'CLOSED' }, { verdict: 'CLOSED' },
      { verdict: null }, { verdict: null },
    ]);
    const queue = cohort('qu', 'phantom', 'queue', Array.from({ length: 8 }, (): JobSpec => ({ verdict: 'MERGED' })));
    const conflict = cohort('cf', 'phantom', 'conflict', Array.from({ length: 3 }, (): JobSpec => ({ verdict: 'CLOSED' })));
    const base = cohort('base', 'phantom', null, baselineSpecs());
    const dir = await runsDir('runs-gap',
      [...review.jobs, ...queue.jobs, ...conflict.jobs, ...base.jobs],
      [...review.events, ...queue.events, ...conflict.events, ...base.events]);

    const items = await mergeQueueBlockBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'merge-queue-blocks' });
    expect(item.id).toMatch(/^mq-block-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('review');
    expect(item.title).toContain('held merges');
    expect(item.prompt).toContain('merge_gap:');
    expect(item.prompt).toContain("'review'");
    expect(item.prompt).toContain('0.333');
    expect(item.prompt).toContain('0.750');
    expect(item.prompt).toContain('merge-events.jsonl');
    expect(item.prompt).toContain('phm router outcomes');
    // The healthy and undersized cohorts' reasons stay out of the item.
    expect(item.prompt).not.toContain("'queue'-blocked");
    expect(item.prompt).not.toContain("'conflict'");
  });

  it('emits for a cohort whose resolved merges keep coming back reverted, even at a level merge rate', async () => {
    // 'required_checks'-blocked cohort: 8 resolved — 2 held, 4 reverted,
    // 2 closed-unmerged — merge_rate 0.250 matching the baseline's
    // deliberately equal 0.250, so only revert_share can fire.
    const checks = cohort('rc', 'phantom', 'required_checks', [
      { verdict: 'MERGED' }, { verdict: 'MERGED' },
      { verdict: 'MERGED', reverted: true }, { verdict: 'MERGED', reverted: true },
      { verdict: 'MERGED', reverted: true }, { verdict: 'MERGED', reverted: true },
      { verdict: 'CLOSED' }, { verdict: 'CLOSED' },
    ]);
    const weakBase = cohort('wb', 'phantom', null, [
      { verdict: 'MERGED' }, { verdict: 'MERGED' },
      ...Array.from({ length: 6 }, (): JobSpec => ({ verdict: 'CLOSED' })),
    ]);
    const dir = await runsDir('runs-revert',
      [...checks.jobs, ...weakBase.jobs],
      [...checks.events, ...weakBase.events]);

    const items = await mergeQueueBlockBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.title).toContain('required_checks');
    expect(item.title).toContain('reverted merges');
    expect(item.prompt).toContain('revert_share');
    expect(item.prompt).toContain('4 of the cohort');
    expect(item.prompt).not.toContain('merge_gap:');
  });

  it('stays quiet for healthy, undersized or unresolved-thin cohorts', async () => {
    // 'other'-blocked cohort merges everything held: merge_rate 1.000
    // beats the 0.750 baseline — no gap, no reverts.
    const healthy = cohort('hl', 'phantom', 'other', Array.from({ length: 8 }, (): JobSpec => ({ verdict: 'MERGED' })));
    // 'queue'-blocked cohort is adverse but only 3 jobs — under the
    // recurring floor and under the resolved floor.
    const tiny = cohort('ty', 'phantom', 'queue', Array.from({ length: 3 }, (): JobSpec => ({ verdict: 'CLOSED' })));
    // A 'review' cohort with blocks but almost no resolved verdicts:
    // rates stay unknown, never a guessed failure.
    const pending = cohort('pd', 'phantom', 'review', Array.from({ length: 8 }, (): JobSpec => ({ verdict: null })));
    const base = cohort('bs', 'phantom', null, baselineSpecs());
    const dir = await runsDir('runs-quiet',
      [...healthy.jobs, ...tiny.jobs, ...pending.jobs, ...base.jobs],
      [...healthy.events, ...tiny.events, ...pending.events, ...base.events]);

    expect(await mergeQueueBlockBacklogItems(opts(dir))).toEqual([]);
  });

  it('attributes outcomes to their recorded repo — another repository never leaks', async () => {
    // Adverse 'review' cohorts on both repositories, each with its own
    // unblocked baseline: phantom discovery sees only phantom cells,
    // lexicon discovery only lexicon cells, and the (repo, reason)
    // identity hash keeps their item ids distinct.
    const lex = cohort('lx', 'lexicon', 'review', [
      { verdict: 'MERGED' }, { verdict: 'MERGED' },
      ...Array.from({ length: 6 }, (): JobSpec => ({ verdict: 'CLOSED' })),
    ]);
    const lexBase = cohort('lb', 'lexicon', null, baselineSpecs());
    const phan = cohort('ph', 'phantom', 'review', [
      { verdict: 'MERGED' }, { verdict: 'MERGED' },
      ...Array.from({ length: 6 }, (): JobSpec => ({ verdict: 'CLOSED' })),
    ]);
    const phanBase = cohort('pb', 'phantom', null, baselineSpecs());
    const dir = await runsDir('runs-repo',
      [...lex.jobs, ...lexBase.jobs, ...phan.jobs, ...phanBase.jobs],
      [...lex.events, ...lexBase.events, ...phan.events, ...phanBase.events]);

    const phantomItems = await mergeQueueBlockBacklogItems(opts(dir));
    expect(phantomItems).toHaveLength(1);
    expect(phantomItems[0]).toMatchObject({ repo: REPO });
    const lexItems = await mergeQueueBlockBacklogItems(opts(dir, { repo: OTHER_REPO }));
    expect(lexItems).toHaveLength(1);
    expect(lexItems[0]).toMatchObject({ repo: OTHER_REPO, area: 'merge-queue-blocks' });
    expect(lexItems[0]!.id).not.toBe(phantomItems[0]!.id);
    // A bare fleet-name target resolves the same repository.
    expect(await mergeQueueBlockBacklogItems(opts(dir, { repo: 'lexicon' }))).toHaveLength(1);
  });

  it('emits nothing for a missing or degraded jobs ledger', async () => {
    const empty = await runsDir('runs-empty-dir');
    expect(await mergeQueueBlockBacklogItems(opts(empty))).toEqual([]);
    expect(await mergeQueueBlockBacklogItems(opts(join(home, 'no-such')))).toEqual([]);
    // jobs.jsonl alone, no merge-events ledger: merge_queue stays null
    // on every outcome — no cells, no items, honest silence.
    const jobsOnly = await runsDir('runs-no-events', [
      ...jobRows('solo-0', 'phantom', 700, 'MERGED'),
      ...jobRows('solo-1', 'phantom', 701, 'CLOSED'),
    ]);
    expect(await mergeQueueBlockBacklogItems(opts(jobsOnly))).toEqual([]);
  });

  it('honours the recurring floor, resolved floor, gap bar, item limit and stable ids', async () => {
    const review = cohort('rs', 'phantom', 'review', [
      { verdict: 'MERGED' }, { verdict: 'MERGED' },
      ...Array.from({ length: 4 }, (): JobSpec => ({ verdict: 'CLOSED' })),
      { verdict: null }, { verdict: null },
    ]);
    const base = cohort('br', 'phantom', null, baselineSpecs());
    const dir = await runsDir('runs-stable', [...review.jobs, ...base.jobs], [...review.events, ...base.events]);
    const o = opts(dir);
    const first = await mergeQueueBlockBacklogItems(o);
    const second = await mergeQueueBlockBacklogItems(o);
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    expect(first).toHaveLength(1);
    // A raised recurring floor above the fixture's 8 blocked jobs is fine;
    // a raised resolved floor above 6 resolved verdicts silences the cell.
    expect(await mergeQueueBlockBacklogItems(opts(dir, { minResolved: 9 }))).toEqual([]);
    expect(await mergeQueueBlockBacklogItems(opts(dir, { minJobs: 20 }))).toEqual([]);
    // A raised gap bar above the fixture's ~0.417 deficit silences it.
    expect(await mergeQueueBlockBacklogItems(opts(dir, { mergeGap: 0.6 }))).toEqual([]);
    expect(await mergeQueueBlockBacklogItems(opts(dir, { limit: 0 }))).toHaveLength(1);
    expect(MERGE_QUEUE_BLOCK_MIN_JOBS).toBeGreaterThan(0);
    expect(MERGE_QUEUE_BLOCK_MIN_RESOLVED).toBeGreaterThan(0);
    expect(MERGE_QUEUE_BLOCK_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('pure folds: baseline tallies only the queue-observed unblocked cohort', () => {
    const cell = (over: Partial<MergeQueueReasonOutcomeTally>): MergeQueueReasonOutcomeTally => ({
      reason: 'review', jobs: 0, resolved: 0, held: 0, reverted: 0,
      merge_rate: null, ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null, wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      conflicts: 0, check_failures: 0, retries: 0, recuts: 0,
      ...over,
    });
    const baseline = { jobs: 8, resolved: 8, held: 6, reverted: 0, merge_rate: 0.75 };
    // Below either resolved floor: no signal can fire.
    expect(mergeQueueBlockSignals(cell({ resolved: 5, merge_rate: 0 }), baseline, 6, 0.25))
      .toEqual({ merge_gap: false, revert_share: false });
    expect(mergeQueueBlockSignals(cell({ resolved: 6, merge_rate: 0.2 }), { ...baseline, resolved: 5 }, 6, 0.25))
      .toEqual({ merge_gap: false, revert_share: false });
    // The gap fires only across the bar.
    expect(mergeQueueBlockSignals(cell({ resolved: 6, merge_rate: 0.4 }), baseline, 6, 0.25).merge_gap).toBe(true);
    expect(mergeQueueBlockSignals(cell({ resolved: 6, merge_rate: 0.6 }), baseline, 6, 0.25).merge_gap).toBe(false);
    // Revert share needs both the count floor and the third-of-resolved share.
    expect(mergeQueueBlockSignals(cell({ resolved: 6, merge_rate: 0.75, reverted: 2 }), baseline, 6, 0.25).revert_share).toBe(true);
    expect(mergeQueueBlockSignals(cell({ resolved: 6, merge_rate: 0.75, reverted: 1 }), baseline, 6, 0.25).revert_share).toBe(false);
    expect(mergeQueueBlockSignals(cell({ resolved: 7, merge_rate: 0.75, reverted: 2 }), baseline, 6, 0.25).revert_share).toBe(false);
    // A null rate is unknown, never a zero — no gap can be computed.
    expect(mergeQueueBlockSignals(cell({ resolved: 6, merge_rate: null }), baseline, 6, 0.25).merge_gap).toBe(false);
  });

  it('appends block items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    const review = cohort('di', 'phantom', 'review', [
      { verdict: 'MERGED' }, { verdict: 'MERGED' },
      ...Array.from({ length: 4 }, (): JobSpec => ({ verdict: 'CLOSED' })),
      { verdict: null }, { verdict: null },
    ]);
    const base = cohort('db', 'phantom', null, baselineSpecs());
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), [...review.jobs, ...base.jobs].join('\n') + '\n');
    await writeFile(join(runs, 'metrics', 'merge-events.jsonl'), [...review.events, ...base.events].join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const blockItems = first.items.filter((i) => i.id.startsWith('mq-block-'));
    expect(blockItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(blockItems)).toBe(1);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('mq-block-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('mq-block-'))).toHaveLength(1);
  });
});
