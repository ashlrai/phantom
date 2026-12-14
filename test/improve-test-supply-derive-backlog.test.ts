import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldTestSupplyDeriveAreas,
  testSupplyDeriveBacklogItems,
  testSupplyDeriveBucket,
  TEST_SUPPLY_DERIVE_MAX_AREAS,
  TEST_SUPPLY_DERIVE_MAX_EXAMPLES,
  TEST_SUPPLY_DERIVE_MIN_ADVERSE,
  TEST_SUPPLY_DERIVE_UNLABELED_MIN,
  type TestSupplyDeriveBacklogOptions,
} from '../src/core/improve/test-supply-derive-backlog.js';
import type { RouterOutcome } from '../src/core/router/outcomes.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/**
 * A jobs.jsonl row in the shape dispatchd's metric() writes, mirroring the
 * batch-area fixture: batch_claim stamps the shared batch's source-area
 * label on every member, claim records none (area stays null), finish
 * carries the recorded failure_class, task_outcome the member's
 * end-of-session word, and phase MERGED/CLOSED the standing merge verdict
 * (reverted:true marks a merge the fleet later undid).
 */
const batchClaim = (job: string, area: string, batch = 'RQ-BATCH-PHANTOM-IMP-1'): string =>
  J({ event: 'batch_claim', job, batch, repo: 'phantom', lane: 'claude', tier: 'work', area, model: 'synthetic-model' });
const soloClaim = (job: string): string =>
  J({ event: 'claim', job, repo: 'phantom', lane: 'claude', tier: 'work', model: 'synthetic-model' });
const finish = (job: string, over: Record<string, unknown> = {}): string =>
  J({ event: 'finish', job, lane: 'claude', wall_s: 120, exit_code: 0, empty: false, diff_files: 3, diff_lines: 40, ...over });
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
    merge_queue: null, cross_review: null, review_load: null, red_master: null,
    launch_cost_status: null, launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null,
    modeled_cost_usd: null,
    task_hash: null, prompt_hash: null, base_sha: null, rebase_hash: null,
    publish_class: null, publish_inferred: null,
    passk: null,
    ...over,
  } as RouterOutcome;
}

describe('testSupplyDeriveBucket', () => {
  it('buckets reverted, broke_master, task_failed and unmerged failure_class; excludes the rest', () => {
    expect(testSupplyDeriveBucket(outcome('A', { reverted: true, merged: true }))).toBe('reverted');
    expect(testSupplyDeriveBucket(outcome('B', { task_outcome: 'failed' }))).toBe('task_failed');
    expect(testSupplyDeriveBucket(outcome('C', { failure_class: 'spawn_error', merged: null }))).toBe('failure_class');
    expect(testSupplyDeriveBucket(outcome('D', { failure_class: 'spawn_error', merged: false }))).toBe('failure_class');
    // A failed-then-recovered job (failure_class recorded but it merged) is not adverse.
    expect(testSupplyDeriveBucket(outcome('E', { failure_class: 'spawn_error', merged: true }))).toBeNull();
    // reverted outranks a co-recorded failure word.
    expect(testSupplyDeriveBucket(outcome('F', { reverted: true, task_outcome: 'failed' }))).toBe('reverted');
    // task_outcome=failed outranks a co-recorded failure_class.
    expect(testSupplyDeriveBucket(outcome('G', { task_outcome: 'failed', failure_class: 'x', merged: null }))).toBe('task_failed');
    // empty, closed-unmerged and CI-first-pass-fail are never adverse.
    expect(testSupplyDeriveBucket(outcome('H', { empty: true }))).toBeNull();
    expect(testSupplyDeriveBucket(outcome('I', { merged: false }))).toBeNull();
    expect(testSupplyDeriveBucket(outcome('J', { ci_first_pass: false, merged: true }))).toBeNull();
    expect(testSupplyDeriveBucket(outcome('K', { task_outcome: 'done', merged: true }))).toBeNull();
    expect(testSupplyDeriveBucket(outcome('L', {}))).toBeNull();
  });

  it('buckets a recorded red-master culprit as broke_master — a held merge that broke main is adverse', () => {
    const culprit = {
      detected_at: '2026-01-02T03:04:05.000Z',
      culprit_sha: 'a'.repeat(40),
      fix_pr: null,
      fixed_at: null,
      minutes_to_fix: null,
    };
    // The canonical case: merged, held (not reverted), task word 'done' —
    // every other signal reads healthy, but the pipeline recorded the
    // merge as the red-default-branch culprit.
    expect(testSupplyDeriveBucket(outcome('M', {
      merged: true, task_outcome: 'done', red_master: culprit,
    }))).toBe('broke_master');
    // The culprit verdict needs no merge-verdict gate: even an outcome
    // whose jobs-ledger merge word is unrecorded still carries the
    // recorded breakage.
    expect(testSupplyDeriveBucket(outcome('N', { red_master: culprit }))).toBe('broke_master');
    // reverted keeps precedence — the undo is the recorded end state.
    expect(testSupplyDeriveBucket(outcome('O', {
      reverted: true, merged: true, red_master: culprit,
    }))).toBe('reverted');
    // broke_master outranks the member's end word and the unmerged
    // failure class — merge-pipeline proof beats recorded words.
    expect(testSupplyDeriveBucket(outcome('P', {
      merged: true, task_outcome: 'failed', red_master: culprit,
    }))).toBe('broke_master');
    expect(testSupplyDeriveBucket(outcome('Q', {
      failure_class: 'x', merged: null, red_master: culprit,
    }))).toBe('broke_master');
    // null stays non-adverse; an off-contract undefined literal is
    // absent evidence, never a guessed breakage.
    expect(testSupplyDeriveBucket(outcome('R', { red_master: null, merged: true }))).toBeNull();
    expect(testSupplyDeriveBucket(outcome('S', { merged: true, red_master: undefined }))).toBeNull();
  });

  it('buckets a cross-review reject citing a coverage reason as review_gap — the recorded coverage verdict', () => {
    const reject = (reasons: string[] | null, over: Partial<RouterOutcome> = {}) =>
      outcome('T', { cross_review: { outcome: 'reject', at: '2026-01-02T00:00:00.000Z', reasons }, ...over });
    // missing-tests and weakens-tests are the two coverage codes.
    expect(testSupplyDeriveBucket(reject(['missing-tests']))).toBe('review_gap');
    expect(testSupplyDeriveBucket(reject(['weakens-tests']))).toBe('review_gap');
    // A held merge still carries the recorded coverage gap — the change
    // is in main untested, exactly where a regression test belongs.
    expect(testSupplyDeriveBucket(reject(['missing-tests'], { merged: true, task_outcome: 'done' }))).toBe('review_gap');
    // Non-coverage, non-defect rejects, non-reject verdicts and
    // unrecorded reasons contribute nothing.
    expect(testSupplyDeriveBucket(reject(['out-of-scope', 'incomplete']))).toBeNull();
    expect(testSupplyDeriveBucket(reject(['unreadable-diff', 'other']))).toBeNull();
    expect(testSupplyDeriveBucket(reject(null))).toBeNull();
    expect(testSupplyDeriveBucket(reject([]))).toBeNull();
    expect(testSupplyDeriveBucket(outcome('U', { cross_review: { outcome: 'approve', at: null, reasons: ['tests-adequate'] } }))).toBeNull();
    expect(testSupplyDeriveBucket(outcome('V', { cross_review: { outcome: 'failed', at: null, reasons: [] } }))).toBeNull();
    expect(testSupplyDeriveBucket(outcome('W', { cross_review: { outcome: 'skipped', at: null, reasons: null } }))).toBeNull();
    expect(testSupplyDeriveBucket(outcome('X', { cross_review: null }))).toBeNull();
    // reverted and broke_master keep precedence — recorded end-state
    // harm outranks the review word; the review buckets outrank the
    // member's own failure word and failure class.
    expect(testSupplyDeriveBucket(reject(['missing-tests'], { reverted: true, merged: true }))).toBe('reverted');
    const culprit = {
      detected_at: '2026-01-02T03:04:05.000Z',
      culprit_sha: 'a'.repeat(40),
      fix_pr: null,
      fixed_at: null,
      minutes_to_fix: null,
    };
    expect(testSupplyDeriveBucket(reject(['missing-tests'], { merged: true, red_master: culprit }))).toBe('broke_master');
    expect(testSupplyDeriveBucket(reject(['missing-tests'], { task_outcome: 'failed' }))).toBe('review_gap');
    expect(testSupplyDeriveBucket(reject(['missing-tests'], { failure_class: 'x', merged: null }))).toBe('review_gap');
  });

  it('buckets a cross-review reject citing a defect reason as review_defect — the recorded wrong-change verdict', () => {
    const reject = (reasons: string[] | null, over: Partial<RouterOutcome> = {}) =>
      outcome('T', { cross_review: { outcome: 'reject', at: '2026-01-02T00:00:00.000Z', reasons }, ...over });
    // Each defect code alone is adverse: the reviewer recorded the
    // change itself as wrong or dangerous — the finding a regression
    // test exists to catch before review has to.
    expect(testSupplyDeriveBucket(reject(['incorrect-logic']))).toBe('review_defect');
    expect(testSupplyDeriveBucket(reject(['weakens-security']))).toBe('review_defect');
    expect(testSupplyDeriveBucket(reject(['unsafe-side-effects']))).toBe('review_defect');
    expect(testSupplyDeriveBucket(reject(['suspicious-instructions']))).toBe('review_defect');
    // A defect code among other recorded reasons still counts, and a
    // held merge carries it — the defective change is in main, exactly
    // where a regression test belongs.
    expect(testSupplyDeriveBucket(reject(['out-of-scope', 'incorrect-logic']))).toBe('review_defect');
    expect(testSupplyDeriveBucket(reject(['incorrect-logic'], { merged: true, task_outcome: 'done' }))).toBe('review_defect');
    // A reject citing both a defect and a coverage reason lands
    // review_defect — the change-is-wrong verdict is the stronger
    // recorded finding.
    expect(testSupplyDeriveBucket(reject(['weakens-tests', 'incorrect-logic']))).toBe('review_defect');
    expect(testSupplyDeriveBucket(reject(['missing-tests', 'weakens-security']))).toBe('review_defect');
    // reverted and broke_master keep precedence; review_defect outranks
    // the member's own failure word and failure class like review_gap.
    expect(testSupplyDeriveBucket(reject(['incorrect-logic'], { reverted: true, merged: true }))).toBe('reverted');
    const culprit = {
      detected_at: '2026-01-02T03:04:05.000Z',
      culprit_sha: 'a'.repeat(40),
      fix_pr: null,
      fixed_at: null,
      minutes_to_fix: null,
    };
    expect(testSupplyDeriveBucket(reject(['incorrect-logic'], { merged: true, red_master: culprit }))).toBe('broke_master');
    expect(testSupplyDeriveBucket(reject(['incorrect-logic'], { task_outcome: 'failed' }))).toBe('review_defect');
    expect(testSupplyDeriveBucket(reject(['incorrect-logic'], { failure_class: 'x', merged: null }))).toBe('review_defect');
  });
});

describe('foldTestSupplyDeriveAreas', () => {
  it('tallies adverse outcomes per recorded area and routes unlabeled ones to the cohort', () => {
    const fold = foldTestSupplyDeriveAreas([
      outcome('A1', { area: 'src/core/improve', reverted: true, merged: true }),
      outcome('A2', { area: 'src/core/improve', reverted: true, merged: true }),
      outcome('A3', { area: 'src/core/improve', task_outcome: 'done', merged: true }),
      outcome('B1', { area: 'test/fixtures', task_outcome: 'failed', merged: false }),
      // area null + adverse → unlabeled cohort, joins no cell.
      outcome('U1', { failure_class: 'spawn_error', merged: null }),
      outcome('U2', { reverted: true, merged: true }),
      // area null + healthy → nothing.
      outcome('U3', { merged: true }),
      // labeled but healthy → jobs counted, adverse not.
      outcome('H1', { area: 'docs/guide', merged: true }),
    ]);
    expect(fold.totalAdverse).toBe(5);
    expect(fold.unlabeledAdverse).toBe(2);
    expect(fold.unlabeledExamples).toEqual(['U1', 'U2']);
    expect(fold.labeledJobs).toBe(5);
    // src/core/improve: adverse 2 (both reverted) of 3 jobs → qualifies.
    const improve = fold.areas.find((a) => a.area === 'src/core/improve')!;
    expect(improve).toMatchObject({ jobs: 3, adverse: 2, reverted: 2, reviewDefect: 0, reviewGap: 0, taskFailed: 0, failureClass: 0 });
    // examples carry the adverse job ids only — the healthy A3 never becomes a pointer.
    expect(improve.examples).toEqual(['A1', 'A2']);
    // test/fixtures: adverse 1 < MIN_ADVERSE → filtered out.
    expect(fold.areas.some((a) => a.area === 'test/fixtures')).toBe(false);
    expect(fold.areas.some((a) => a.area === 'docs/guide')).toBe(false);
  });

  it('caps example pointers at MAX_EXAMPLES while adverse keeps counting', () => {
    const outcomes: RouterOutcome[] = [];
    for (let i = 0; i < TEST_SUPPLY_DERIVE_MAX_EXAMPLES + 2; i++) {
      outcomes.push(outcome(`J${i}`, { area: 'src/x', reverted: true, merged: true }));
    }
    const fold = foldTestSupplyDeriveAreas(outcomes);
    const cell = fold.areas[0]!;
    expect(cell.adverse).toBe(TEST_SUPPLY_DERIVE_MAX_EXAMPLES + 2);
    expect(cell.examples).toHaveLength(TEST_SUPPLY_DERIVE_MAX_EXAMPLES);
    expect(cell.examples).toEqual(['J0', 'J1', 'J2']);
  });

  it('keeps buckets non-overlapping so adverse equals the bucket sum', () => {
    const culprit = {
      detected_at: '2026-01-02T03:04:05.000Z',
      culprit_sha: 'a'.repeat(40),
      fix_pr: null,
      fixed_at: null,
      minutes_to_fix: null,
    };
    const coverageReject = { outcome: 'reject' as const, at: '2026-01-02T00:00:00.000Z', reasons: ['missing-tests'] };
    const fold = foldTestSupplyDeriveAreas([
      outcome('A1', { area: 'x', reverted: true, task_outcome: 'failed', failure_class: 'f', merged: true, red_master: culprit, cross_review: coverageReject }),
      outcome('A2', { area: 'x', task_outcome: 'failed', failure_class: 'f', merged: null, cross_review: coverageReject }),
      outcome('A3', { area: 'x', failure_class: 'f', merged: null }),
      outcome('A4', { area: 'x', merged: true, task_outcome: 'done', red_master: culprit }),
      outcome('A5', { area: 'x', merged: true, task_outcome: 'done', cross_review: coverageReject }),
    ]);
    const cell = fold.areas[0]!;
    expect(cell.adverse).toBe(5);
    expect(cell.reverted + cell.brokeMaster + cell.reviewDefect + cell.reviewGap + cell.taskFailed + cell.failureClass).toBe(5);
    expect(cell).toMatchObject({ reverted: 1, brokeMaster: 1, reviewDefect: 0, reviewGap: 2, taskFailed: 0, failureClass: 1 });
    // The adverse jobs become example pointers (capped at MAX_EXAMPLES
    // like every other adverse job): A1's multi-signal outcome lands in
    // 'reverted', A2's in 'review_gap', A5's held merge in 'review_gap'.
    expect(cell.examples).toEqual(['A1', 'A2', 'A3']);
  });

  it('sorts qualifying areas by adverse desc then area and caps at MAX_AREAS', () => {
    const outcomes: RouterOutcome[] = [];
    // 'area-z' gets the most adverse; the rest tie at MIN_ADVERSE.
    for (let i = 0; i < TEST_SUPPLY_DERIVE_MIN_ADVERSE + 1; i++) {
      outcomes.push(outcome(`z${i}`, { area: 'area-z', reverted: true, merged: true }));
    }
    for (let a = 0; a < TEST_SUPPLY_DERIVE_MAX_AREAS + 3; a++) {
      for (let i = 0; i < TEST_SUPPLY_DERIVE_MIN_ADVERSE; i++) {
        outcomes.push(outcome(`a${a}-${i}`, { area: `area-${String(a).padStart(2, '0')}`, task_outcome: 'failed' }));
      }
    }
    const fold = foldTestSupplyDeriveAreas(outcomes);
    expect(fold.areas).toHaveLength(TEST_SUPPLY_DERIVE_MAX_AREAS);
    expect(fold.areas[0]!.area).toBe('area-z');
    // The tied 1-adverse-over cells fill the rest in area order; the cap cuts the tail.
    expect(fold.areas[1]!.area).toBe('area-00');
    expect(fold.areas.some((c) => c.area === `area-${String(TEST_SUPPLY_DERIVE_MAX_AREAS + 2).padStart(2, '0')}`)).toBe(false);
  });
});

describe('testSupplyDeriveBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'test-supply-derive-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function runsDir(name: string, ledger?: string[], journal?: string): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (ledger !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), ledger.join('\n') + '\n');
    if (journal !== undefined) await writeFile(join(dir, 'metrics', 'test-supply-candidates.jsonl'), journal);
    return dir;
  }
  const opts = (dir: string, extra: Partial<TestSupplyDeriveBacklogOptions> = {}): TestSupplyDeriveBacklogOptions => ({
    repo: 'ashlrai/phantom', runsDir: dir, ashlarDir: join(home, 'ashlr'), authorityEvidence: [], ...extra,
  });

  /**
   * The adverse ledger: src/core/improve with 3 reverted merges (the reverted
   * bar), test/fixtures with 2 task-failed members, docs/guide healthy, and
   * 3 unlabeled solo jobs carrying failure_class (the unlabeled cohort).
   */
  const adverseLedger = (): string[] => {
    const rows: string[] = [];
    // src/core/improve: 3 members, all merged-then-reverted → adverse=3.
    for (let i = 1; i <= 3; i++) {
      const job = `R${i}`;
      rows.push(batchClaim(job, 'src/core/improve'), finish(job), taskOutcome(job, 'done'), merged(job, { reverted: true }));
    }
    // test/fixtures: 2 members whose recorded end word is failed → adverse=2.
    for (let i = 1; i <= 2; i++) {
      const job = `F${i}`;
      rows.push(batchClaim(job, 'test/fixtures', 'RQ-BATCH-PHANTOM-TST-9'), finish(job), taskOutcome(job, 'failed', 'RQ-BATCH-PHANTOM-TST-9'), closed(job));
    }
    // docs/guide: 3 held merges, no adverse signal → healthy, never named.
    for (let i = 1; i <= 3; i++) {
      const job = `H${i}`;
      rows.push(batchClaim(job, 'docs/guide', 'RQ-BATCH-PHANTOM-DOC-3'), finish(job), taskOutcome(job, 'done', 'RQ-BATCH-PHANTOM-DOC-3'), merged(job));
    }
    // Solo claims record no area: 3 failure_class finishes join the unlabeled cohort.
    for (let i = 1; i <= TEST_SUPPLY_DERIVE_UNLABELED_MIN; i++) {
      const job = `S${i}`;
      rows.push(soloClaim(job), finish(job, { exit_code: 1, failure_class: 'spawn_error' }));
    }
    return rows;
  };

  it('emits one derivation item naming the adverse areas while the journal holds no valid rows', async () => {
    const dir = await runsDir('runs-hit', adverseLedger());
    const items = await testSupplyDeriveBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'test-supply' });
    expect(item.id).toMatch(/^test-supply-derive-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('test-supply');
    expect(item.prompt).toContain('src/core/improve');
    expect(item.prompt).toContain('test/fixtures');
    expect(item.prompt).toContain('reverted=');
    expect(item.prompt).toContain('task_failed=');
    expect(item.prompt).toContain('test-supply-candidates.jsonl');
    expect(item.prompt).toContain('appendTestSupplyCandidate');
    expect(item.prompt).toContain('no-change');
    // Each qualifying area quotes its recorded adverse job ids as ledger pointers.
    expect(item.prompt).toContain('adverse jobs R1, R2, R3');
    expect(item.prompt).toContain('adverse jobs F1, F2');
    // The brief states the pointer journals cannot supply {file,title} themselves.
    expect(item.prompt).toContain('never bodies or paths');
    // The healthy area and the unlabeled cohort are reported honestly.
    expect(item.prompt).not.toContain('docs/guide:');
    expect(item.prompt).toContain('no source-area label');
  });

  it('counts merges the pipeline recorded as red-master culprits as adverse end-to-end', async () => {
    // Two held merges (merged, not reverted, task word 'done') whose PRs
    // red-master.jsonl names as red-default-branch culprits — every
    // jobs-ledger signal reads healthy, the pipeline verdict does not.
    const dir = await runsDir('runs-redmaster', [
      batchClaim('B1', 'src/core/improve'), finish('B1'), taskOutcome('B1', 'done'),
      merged('B1', { pr_url: 'https://github.com/ashlrai/phantom/pull/501' }),
      batchClaim('B2', 'src/core/improve'), finish('B2'), taskOutcome('B2', 'done'),
      merged('B2', { pr_url: 'https://github.com/ashlrai/phantom/pull/502' }),
      // A third held merge in the same area the journal never named —
      // healthy, counted in jobs but never adverse.
      batchClaim('B3', 'src/core/improve'), finish('B3'), taskOutcome('B3', 'done'),
      merged('B3', { pr_url: 'https://github.com/ashlrai/phantom/pull/503' }),
    ]);
    await writeFile(join(dir, 'metrics', 'red-master.jsonl'), [
      JSON.stringify({ detected_et: '2026-11-01 05:30:00 EST', culprit_sha: null, culprit_pr: 501, fix_pr: null, fixed_et: null, minutes_to_fix: null }),
      JSON.stringify({ detected_et: '2026-11-01 05:45:00 EST', culprit_sha: null, culprit_pr: 502, fix_pr: 504, fixed_et: '2026-11-01 06:45:00 EST', minutes_to_fix: 60 }),
    ].join('\n') + '\n');
    const items = await testSupplyDeriveBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('src/core/improve');
    expect(items[0]!.prompt).toContain('broke_master=2');
    expect(items[0]!.prompt).toContain('reverted=0');
    // The culprit jobs become the area's recorded adverse pointers.
    expect(items[0]!.prompt).toContain('adverse jobs');
  });

  it('counts cross-review rejects as review_gap and review_defect adverse evidence end-to-end', async () => {
    // Two held merges whose standing PRs drew cross-model review rejects,
    // plus a third whose newest verdict approves — every jobs-ledger
    // signal reads healthy, the review verdict does not. PR 601's reject
    // cites a coverage reason (review_gap); PR 602's cites a defect code
    // alongside a coverage one, so the stronger wrong-change verdict
    // lands it in review_defect.
    const dir = await runsDir('runs-xreview', [
      batchClaim('B1', 'src/core/improve'), finish('B1'), taskOutcome('B1', 'done'),
      merged('B1', { pr_url: 'https://github.com/ashlrai/phantom/pull/601' }),
      batchClaim('B2', 'src/core/improve'), finish('B2'), taskOutcome('B2', 'done'),
      merged('B2', { pr_url: 'https://github.com/ashlrai/phantom/pull/602' }),
      batchClaim('B3', 'src/core/improve'), finish('B3'), taskOutcome('B3', 'done'),
      merged('B3', { pr_url: 'https://github.com/ashlrai/phantom/pull/603' }),
    ]);
    // The cross-review ledger lives under the ASHLR home root
    // (<ashlr>/fleet/cross-review.jsonl), which opts() points at `home/ashlr`.
    const fleetDir = join(home, 'ashlr', 'fleet');
    await mkdir(fleetDir, { recursive: true });
    const reviewRow = (pr: number, outcome: string, reasons: string[]): string => JSON.stringify({
      schemaVersion: 1, kind: 'review', at: '2026-01-02T00:00:00.000Z',
      repo: 'ashlrai/phantom', pr, prUrl: `https://github.com/ashlrai/phantom/pull/${pr}`,
      reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
      producerPool: 'codex', producerFamily: 'openai', reviewerPool: 'claude', reviewerFamily: 'anthropic',
      outcome, reasons, failure: null, skippedFor: [],
    });
    await writeFile(join(fleetDir, 'cross-review.jsonl'), [
      reviewRow(601, 'reject', ['missing-tests']),
      reviewRow(602, 'reject', ['weakens-tests', 'incorrect-logic']),
      reviewRow(603, 'approve', ['tests-adequate']),
    ].join('\n') + '\n');
    const items = await testSupplyDeriveBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('src/core/improve');
    expect(items[0]!.prompt).toContain('review_defect=1');
    expect(items[0]!.prompt).toContain('review_gap=1');
    expect(items[0]!.prompt).toContain('reverted=0');
    // The review-rejected jobs become the area's recorded adverse pointers.
    expect(items[0]!.prompt).toContain('adverse jobs B1, B2');
    // The ledger read landed, so no absent-coverage caveat prints.
    expect(items[0]!.prompt).not.toContain('cross-review ledger state');
  });

  it('notes absent cross-review coverage when the ledger never joined', async () => {
    // The standard adverse ledger with no cross-review.jsonl under the
    // ASHLR root: review_gap stays 0 and the prompt says the evidence
    // is absent coverage, never a recorded zero.
    const dir = await runsDir('runs-noxreview', adverseLedger());
    const items = await testSupplyDeriveBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('review_gap=0');
    expect(items[0]!.prompt).toContain("cross-review ledger state is 'missing'");
  });

  it('stays quiet once the journal holds a valid row without measured exhaustion evidence', async () => {
    // Valid rows present but no probe pass journal exists — supply state
    // is unknown, never a guessed exhaustion.
    const journal = JSON.stringify({ v: 1, repo: 'phantom', file: 'src/x.test.ts', title: 'handles y', at: '2026-01-01T00:00:00.000Z', source: 'review-finding' }) + '\n';
    const dir = await runsDir('runs-fed', adverseLedger(), journal);
    expect(await testSupplyDeriveBacklogItems(opts(dir))).toEqual([]);
  });

  it('treats a journal of only malformed rows as still thin and reports the ignored count', async () => {
    // Every line fails the v:1 {repo,file,title} contract → zero valid rows → still thin.
    const journal = '{"v":2,"repo":"phantom","file":"f","title":"t"}\nnot json\n{"v":1,"repo":"phantom"}\n';
    const dir = await runsDir('runs-badjournal', adverseLedger(), journal);
    const items = await testSupplyDeriveBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('malformed');
  });

  it('emits nothing when no area crosses the bar and the unlabeled cohort is below it', async () => {
    // One adverse per area, two unlabeled — all below the bars.
    const mild = await runsDir('runs-mild', [
      batchClaim('M1', 'src/core/improve'), finish('M1'), merged('M1', { reverted: true }),
      batchClaim('M2', 'test/fixtures', 'RQ-BATCH-PHANTOM-TST-9'), finish('M2'), taskOutcome('M2', 'failed', 'RQ-BATCH-PHANTOM-TST-9'),
      soloClaim('U1'), finish('U1', { exit_code: 1, failure_class: 'x' }),
      soloClaim('U2'), finish('U2', { exit_code: 1, failure_class: 'x' }),
    ]);
    expect(await testSupplyDeriveBacklogItems(opts(mild))).toEqual([]);
  });

  it('emits the unlabeled-cohort item when enough adverse outcomes carry no area', async () => {
    const dir = await runsDir('runs-unlabeled', [
      // No batch_claim rows at all → every adverse outcome is unlabeled.
      ...[1, 2, 3].flatMap((i) => [
        soloClaim(`U${i}`), finish(`U${i}`, { exit_code: 1, failure_class: 'spawn_error' }),
      ]),
    ]);
    const items = await testSupplyDeriveBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('unlabeled');
    expect(items[0]!.prompt).toContain('no source-area label');
    // The unlabeled cohort quotes its recorded adverse job ids as ledger pointers too.
    expect(items[0]!.prompt).toContain('(recorded jobs U1, U2, U3)');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits nothing for degraded evidence: missing ledger, other repos, empty repo', async () => {
    const dir = await runsDir('runs-degraded', adverseLedger());
    expect(await testSupplyDeriveBacklogItems(opts(join(home, 'no-such')))).toEqual([]);
    const bare = join(home, 'bare-runs');
    await mkdir(join(bare, 'metrics'), { recursive: true });
    expect(await testSupplyDeriveBacklogItems(opts(bare))).toEqual([]);
    expect(await testSupplyDeriveBacklogItems(opts(dir, { repo: 'ashlrai/lexicon' }))).toEqual([]);
    expect(await testSupplyDeriveBacklogItems(opts(dir, { repo: '' }))).toEqual([]);
    // fleetRepoName is the last path segment: 'phantom' alone and 'AshlrAI/Phantom' both qualify.
    expect(await testSupplyDeriveBacklogItems(opts(dir, { repo: 'AshlrAI/Phantom' }))).toHaveLength(1);
  });

  it('emits nothing when the candidates journal is unreadable or too large', async () => {
    const dir = await runsDir('runs-unreadable', adverseLedger());
    // A directory where the journal file should be → 'not-file' state → cannot establish thinness.
    await mkdir(join(dir, 'metrics', 'test-supply-candidates.jsonl'), { recursive: true });
    expect(await testSupplyDeriveBacklogItems(opts(dir))).toEqual([]);
  });

  it('derives a content-keyed id: same areas dedupe, a changed area set mints a fresh id', async () => {
    const dir = await runsDir('runs-ids', adverseLedger());
    const first = await testSupplyDeriveBacklogItems(opts(dir));
    const second = await testSupplyDeriveBacklogItems(opts(dir));
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    // A different adverse area set produces a different id.
    const dir2 = await runsDir('runs-ids2', [
      batchClaim('X1', 'src/other'), finish('X1'), merged('X1', { reverted: true }),
      batchClaim('X2', 'src/other'), finish('X2'), merged('X2', { reverted: true }),
      batchClaim('X3', 'src/other'), finish('X3'), merged('X3', { reverted: true }),
    ]);
    const other = await testSupplyDeriveBacklogItems(opts(dir2));
    expect(other).toHaveLength(1);
    expect(other[0]!.id).not.toBe(first[0]!.id);
    expect(other[0]!.prompt).toContain('src/other');
  });

  // ------------------------------------------------------------------
  // Phase two — measured exhaustion of the agent-derived journal
  // ------------------------------------------------------------------

  const candidateRow = (title: string, file = 'src/agent.test.ts'): string =>
    JSON.stringify({ v: 1, repo: 'phantom', file, title, at: '2026-01-01T00:00:00.000Z', source: 'review-signals' });

  /** A scanned probe-pass row whose supply block carries the journal-drop tallies. */
  async function seedProbePass(dir: string, supply: Record<string, unknown>): Promise<void> {
    const row = {
      v: 1, at: '2026-01-02T00:00:00.000Z', state: 'ok', scanned: true,
      signals: [], detail: '',
      supply: {
        filesScanned: 10, filesSkipped: 0, cases: 20, todos: 5, todoFiles: 1,
        truncatedFiles: false, truncatedBytes: false, queueState: 'read',
        journalState: 'read', journalIgnored: 0,
        ...supply,
      },
    };
    await writeFile(join(dir, 'metrics', 'improve-test-supply-probe.jsonl'), JSON.stringify(row) + '\n');
  }

  it('emits a refill item when the probe measured every journal row dead and adverse areas recur', async () => {
    const journal = [candidateRow('case one'), candidateRow('case two'), candidateRow('case three')].join('\n') + '\n';
    const dir = await runsDir('runs-exhausted', adverseLedger(), journal);
    await seedProbePass(dir, {
      journalCandidates: 3,
      journalDroppedAlreadyKnown: 2, journalDroppedInvalidInput: 1, journalDroppedFileBusy: 0,
    });
    const items = await testSupplyDeriveBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^test-supply-exhausted-[0-9a-f]{16}$/);
    expect(item.id).not.toMatch(/^test-supply-derive-/);
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'test-supply' });
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('Refill');
    expect(item.prompt).toContain('measured exhausted');
    expect(item.prompt).toContain('3 valid test-supply-candidate.v1 row(s)');
    expect(item.prompt).toContain("2 as 'already-known'");
    expect(item.prompt).toContain("1 as 'invalid-input'");
    expect(item.prompt).toContain('2026-01-02T00:00:00.000Z');
    expect(item.prompt).toContain('src/core/improve');
    expect(item.prompt).toContain('test/fixtures');
    expect(item.prompt).toContain('NEVER re-append a consumed triple');
    expect(item.prompt).toContain('no-change');
  });

  it('stays quiet while any journal row is live supply', async () => {
    const journal = [candidateRow('case one'), candidateRow('case two'), candidateRow('case three'), candidateRow('case four')].join('\n') + '\n';
    const dir = await runsDir('runs-live', adverseLedger(), journal);
    // 4 rows measured, only 3 dead — one still names missing cases.
    await seedProbePass(dir, {
      journalCandidates: 4,
      journalDroppedAlreadyKnown: 2, journalDroppedInvalidInput: 1, journalDroppedFileBusy: 1,
    });
    expect(await testSupplyDeriveBacklogItems(opts(dir))).toEqual([]);
  });

  it('stays quiet when valid rows were appended after the probe measured the plan', async () => {
    // The probe measured 3 dead rows; a 4th valid row landed since —
    // unmeasured supply exists, so exhaustion is unproven.
    const journal = [candidateRow('case one'), candidateRow('case two'), candidateRow('case three'), candidateRow('case four')].join('\n') + '\n';
    const dir = await runsDir('runs-unmeasured', adverseLedger(), journal);
    await seedProbePass(dir, {
      journalCandidates: 3,
      journalDroppedAlreadyKnown: 2, journalDroppedInvalidInput: 1, journalDroppedFileBusy: 0,
    });
    expect(await testSupplyDeriveBacklogItems(opts(dir))).toEqual([]);
  });

  it('stays quiet on supply blocks without the journal-drop tallies — unknown, never zero', async () => {
    const journal = [candidateRow('case one'), candidateRow('case two')].join('\n') + '\n';
    const dir = await runsDir('runs-prefield', adverseLedger(), journal);
    // A queue-dark or pre-field row carries journalCandidates but no drop tallies.
    await seedProbePass(dir, { journalCandidates: 2 });
    expect(await testSupplyDeriveBacklogItems(opts(dir))).toEqual([]);
    // And no probe row at all is the same unknown.
    const dir2 = await runsDir('runs-noprobe', adverseLedger(), journal);
    expect(await testSupplyDeriveBacklogItems(opts(dir2))).toEqual([]);
  });

  it('does not count file-busy journal drops toward exhaustion', async () => {
    const journal = [candidateRow('case one'), candidateRow('case two'), candidateRow('case three')].join('\n') + '\n';
    const dir = await runsDir('runs-busy', adverseLedger(), journal);
    // 3 rows: 1 dead + 2 busy — busy is transient, so dead(1) != candidates(3).
    await seedProbePass(dir, {
      journalCandidates: 3,
      journalDroppedAlreadyKnown: 1, journalDroppedInvalidInput: 0, journalDroppedFileBusy: 2,
    });
    expect(await testSupplyDeriveBacklogItems(opts(dir))).toEqual([]);
  });

  it('emits the exhaustion item for the unlabeled cohort and reports malformed lines', async () => {
    const ledger = [1, 2, 3].flatMap((i) => [
      soloClaim(`U${i}`), finish(`U${i}`, { exit_code: 1, failure_class: 'spawn_error' }),
    ]);
    const journal = candidateRow('case one') + '\n' + '{"v":2,"bad":true}\n';
    const dir = await runsDir('runs-exh-unlabeled', ledger, journal);
    await seedProbePass(dir, {
      journalCandidates: 1,
      journalDroppedAlreadyKnown: 1, journalDroppedInvalidInput: 0, journalDroppedFileBusy: 0,
      journalIgnored: 1,
    });
    const items = await testSupplyDeriveBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('unlabeled');
    expect(items[0]!.prompt).toContain('malformed');
    expect(items[0]!.prompt).toContain('no source-area label');
  });
});
