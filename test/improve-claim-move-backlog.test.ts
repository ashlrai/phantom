import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLAIM_MOVE_BACKLOG_MAX_ITEMS,
  CLAIM_MOVE_EMPTY_MIN_KNOWN,
  CLAIM_MOVE_MAX_EXAMPLES,
  CLAIM_MOVE_MIN_EMPTY,
  CLAIM_MOVE_MIN_RESOLVED,
  CLAIM_MOVE_MIN_REVERTED,
  claimMoveBacklogItems,
  claimMoveSignals,
  foldClaimMoveJobExamples,
  type ClaimMoveBacklogOptions,
  type ClaimMoveOutcomeTally,
} from '../src/core/improve/claim-move-backlog.js';
import { foldClaimMoveOutcomes } from '../src/core/router/claim-move-outcomes.js';
import { foldRouterOutcomes, type RouterOutcome } from '../src/core/router/outcomes.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/**
 * A jobs.jsonl row in the shape dispatchd's metric() writes: claim
 * carries the launch's routing decision — lane the lane the job ran,
 * lane_hint the lane the claim left, lane_override the recorded move
 * reason — finish carries the member's recorded empty verdict, and
 * phase MERGED/CLOSED the standing merge verdict (reverted:true marks
 * a merge the fleet later undid). An on-hint claim records no
 * lane_override and clears any earlier override pair.
 */
const movedClaim = (job: string, lane: string, hint: string | null, reason: string, over: Record<string, unknown> = {}): string =>
  J({ event: 'claim', job, repo: 'phantom', lane, lane_hint: hint, lane_override: reason, tier: 'work', model: 'synthetic-model', ...over });
const onHintClaim = (job: string, lane: string): string =>
  J({ event: 'claim', job, repo: 'phantom', lane, tier: 'work', model: 'synthetic-model' });
const finish = (job: string, lane: string, empty: boolean, over: Record<string, unknown> = {}): string =>
  J({ event: 'finish', job, lane, wall_s: 120, exit_code: 0, empty, diff_files: empty ? 0 : 3, diff_lines: empty ? 0 : 40, ...over });
const merged = (job: string, lane: string, over: Record<string, unknown> = {}): string =>
  J({ job, phase: 'MERGED', lane, model: 'synthetic-model', tier: 'work', ...over });
const closed = (job: string, lane: string): string =>
  J({ job, phase: 'CLOSED', lane, model: 'synthetic-model', tier: 'work' });

/** One RouterOutcome literal in the fold's own shape for pure-fold tests. */
function outcome(job_id: string, over: Partial<RouterOutcome> = {}): RouterOutcome {
  return {
    schema: 'router.outcome.v1', job_id, lane: 'codex', model: 'synthetic-model', tier: 'work', work_class: null, repo: null, area: null, batch: null, batch_size: null,
    lane_hint: null, lane_override: null, claimed: false,
    sublane: null, ab: null, arm: null,
    merged: null, reverted: null, ci_first_pass: null, cost_usd: null, pool_pct_used: null, wall_s: null,
    tokens_total: null, acus: null, tokens_in: null, tokens_out: null,
    tokens_cache_read: null, tokens_cache_write: null,
    usage_source: null, usage_missing: null,
    ttm_s: null, queue_wait_s: null, ci_wall_s: null, publish_wait_s: null, empty: null, diff_files: null, diff_lines: null,
    exit_code: null, failure_class: null, empty_class: null, empty_tag: null,
    dupcheck_action: null, dupcheck_confidence: null, dupcheck_tag: null,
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

const cell = (over: Partial<ClaimMoveOutcomeTally> = {}): ClaimMoveOutcomeTally => ({
  lane_hint: 'claude', lane: 'codex', jobs: 0, resolved: 0, held: 0, reverted: 0,
  merge_rate: null, ci_first_pass_known: 0, ci_first_pass_rate: null,
  cost_known: 0, cost_usd_mean: null, wall_known: 0, wall_s_mean: null,
  empty_known: 0, empty: 0, empty_rate: null,
  reasons: [], market_matched: 0, market_diverged: 0,
  ...over,
});

describe('foldRouterOutcomes claim-move fields', () => {
  it('keeps the newest claim\'s lane_hint/lane_override pair and clears it on a later on-hint claim', () => {
    const fold = foldRouterOutcomes([
      movedClaim('M1', 'codex', 'claude', 'resource_fit'),
      finish('M1', 'codex', true),
      merged('M1', 'codex'),
      // A later on-hint claim clears the recorded move.
      onHintClaim('M1', 'claude'),
      finish('M1', 'claude', true),
      // An override reason without a recorded hint still joins with lane_hint null.
      movedClaim('M2', 'alpha', null, 'unknown_preference'),
      finish('M2', 'alpha', false),
      closed('M2', 'alpha'),
      // A malformed reason or hint is skipped, never recorded raw.
      movedClaim('M3', 'beta', 'claude', 'NOT_A_CODE'),
      movedClaim('M4', 'beta', 'bad hint', 'resource_fit'),
      onHintClaim('M5', 'gamma'),
      finish('M5', 'gamma', true),
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('M1')?.lane_override).toBeNull();
    expect(byId.get('M1')?.lane_hint).toBeNull();
    expect(byId.get('M2')?.lane_override).toBe('unknown_preference');
    expect(byId.get('M2')?.lane_hint).toBeNull();
    expect(byId.get('M2')?.lane).toBe('alpha');
    expect(byId.get('M3')?.lane_override).toBeNull();
    expect(byId.get('M4')?.lane_override).toBeNull();
    expect(byId.get('M5')?.lane_override).toBeNull();
  });

  it('folds the recorded pairs into per-(hint → lane) cells', () => {
    const cells = foldClaimMoveOutcomes(foldRouterOutcomes([
      movedClaim('A', 'codex', 'claude', 'resource_fit'), finish('A', 'codex', false), merged('A', 'codex'),
      movedClaim('B', 'codex', 'claude', 'resource_fit'), finish('B', 'codex', false), merged('B', 'codex', { reverted: true }),
      onHintClaim('C', 'claude'), finish('C', 'claude', true), merged('C', 'claude'),
    ].join('\n')).outcomes);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      lane_hint: 'claude', lane: 'codex', jobs: 2, resolved: 2, held: 1, reverted: 1,
      reasons: [{ reason: 'resource_fit', jobs: 2 }],
    });
  });
});

describe('claimMoveSignals', () => {
  it('fires empty only at the recurring-and-majority bar', () => {
    expect(claimMoveSignals(cell({ empty_known: CLAIM_MOVE_EMPTY_MIN_KNOWN, empty: CLAIM_MOVE_MIN_EMPTY })).empty).toBe(true);
    // One fewer known verdict or one fewer empty never fires.
    expect(claimMoveSignals(cell({ empty_known: CLAIM_MOVE_EMPTY_MIN_KNOWN - 1, empty: CLAIM_MOVE_MIN_EMPTY })).empty).toBe(false);
    expect(claimMoveSignals(cell({ empty_known: CLAIM_MOVE_EMPTY_MIN_KNOWN, empty: CLAIM_MOVE_MIN_EMPTY - 1 })).empty).toBe(false);
    // Empties below half the known verdicts are attrition, not a pattern.
    expect(claimMoveSignals(cell({ empty_known: 8, empty: 3 })).empty).toBe(false);
    expect(claimMoveSignals(cell({ empty_known: 0, empty: 0 })).empty).toBe(false);
  });

  it('fires reverted only at the recurring-and-material bar', () => {
    expect(claimMoveSignals(cell({ resolved: CLAIM_MOVE_MIN_RESOLVED, reverted: CLAIM_MOVE_MIN_REVERTED })).reverted).toBe(true);
    expect(claimMoveSignals(cell({ resolved: CLAIM_MOVE_MIN_RESOLVED - 1, reverted: CLAIM_MOVE_MIN_REVERTED })).reverted).toBe(false);
    expect(claimMoveSignals(cell({ resolved: CLAIM_MOVE_MIN_RESOLVED, reverted: CLAIM_MOVE_MIN_REVERTED - 1 })).reverted).toBe(false);
    // Reverts below a third of resolved verdicts are ordinary attrition.
    expect(claimMoveSignals(cell({ resolved: 9, reverted: 2 })).reverted).toBe(false);
    expect(claimMoveSignals(cell({ resolved: 6, reverted: 1 })).reverted).toBe(false);
  });
});

describe('foldClaimMoveJobExamples', () => {
  it('collects each signal\'s adverse job_ids per recorded pair and excludes on-hint work', () => {
    const examples = foldClaimMoveJobExamples([
      // No-diff finishes on the claude → codex move.
      outcome('E1', { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: true }),
      outcome('E2', { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: true, merged: true }),
      outcome('E3', { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: false }),
      outcome('E4', { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: null }),
      // Merged-then-reverted on the claude → alpha move.
      outcome('R1', { lane_hint: 'claude', lane: 'alpha', lane_override: 'batch_session', merged: true, reverted: true }),
      outcome('R2', { lane_hint: 'claude', lane: 'alpha', lane_override: 'batch_session', merged: true, reverted: null }),
      outcome('R3', { lane_hint: 'claude', lane: 'alpha', lane_override: 'batch_session', merged: false, reverted: true }),
      outcome('R4', { lane_hint: 'claude', lane: 'alpha', lane_override: 'batch_session', merged: null, reverted: true }),
      // A job can be both an empty finish and a reverted merge.
      outcome('X1', { lane_hint: null, lane: 'codex', lane_override: 'unknown_preference', empty: true, merged: true, reverted: true }),
      // On-hint work records no override and joins no list.
      outcome('S1', { lane_hint: null, lane_override: null, empty: true, merged: true, reverted: true }),
      // A different recorded lane on the same hint is a different pair.
      outcome('D1', { lane_hint: 'claude', lane: 'beta', lane_override: 'resource_fit', empty: true }),
    ]);
    const pairKeyOf = (hint: string | null, lane: string | null) => `${hint ?? ''}\u0000${lane ?? ''}`;
    expect(examples.get(pairKeyOf('claude', 'codex'))).toEqual({ empty: ['E1', 'E2'], reverted: [] });
    expect(examples.get(pairKeyOf('claude', 'alpha'))).toEqual({ empty: [], reverted: ['R1'] });
    expect(examples.get(pairKeyOf(null, 'codex'))).toEqual({ empty: ['X1'], reverted: ['X1'] });
    expect(examples.get(pairKeyOf('claude', 'beta'))).toEqual({ empty: ['D1'], reverted: [] });
    expect(examples.has(pairKeyOf(null, null))).toBe(false);
    expect([...examples.keys()].sort()).toEqual([
      pairKeyOf(null, 'codex'), pairKeyOf('claude', 'alpha'), pairKeyOf('claude', 'beta'), pairKeyOf('claude', 'codex'),
    ].sort());
  });

  it('caps each list at CLAIM_MOVE_MAX_EXAMPLES in first-seen order', () => {
    const outcomes = Array.from({ length: CLAIM_MOVE_MAX_EXAMPLES + 2 }, (_, i) =>
      outcome(`J${i + 1}`, { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: true }));
    const key = `${'claude'}\u0000${'codex'}`;
    const ex = foldClaimMoveJobExamples(outcomes).get(key)!;
    expect(ex.empty).toHaveLength(CLAIM_MOVE_MAX_EXAMPLES);
    expect(ex.empty).toEqual(['J1', 'J2', 'J3']);
  });

  it('never quotes an unsafe-shaped job_id but still counts it in the tallies', () => {
    const key = `${'claude'}\u0000${'codex'}`;
    const examples = foldClaimMoveJobExamples([
      outcome('bad id with spaces', { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: true }),
      outcome('ok-id_2.3', { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: true }),
      outcome('also/bad', { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: true }),
    ]);
    // Only the safe-shaped id is named; the unsafe ones still count in
    // the cell tallies the prompt quotes beside the pointers.
    expect(examples.get(key)).toEqual({ empty: ['ok-id_2.3'], reverted: [] });
    const [c] = foldClaimMoveOutcomes([
      outcome('bad id with spaces', { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: true }),
      outcome('ok-id_2.3', { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: true }),
      outcome('also/bad', { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: true }),
    ]);
    expect(c).toMatchObject({ jobs: 3, empty: 3 });
  });

  it('never quotes a repeated job_id twice', () => {
    const key = `${'claude'}\u0000${'codex'}`;
    const dup = foldClaimMoveJobExamples([
      outcome('D1', { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: true, merged: true, reverted: true }),
      outcome('D1', { lane_hint: 'claude', lane: 'codex', lane_override: 'resource_fit', empty: true }),
    ]).get(key)!;
    expect(dup.empty).toEqual(['D1']);
    expect(dup.reverted).toEqual(['D1']);
  });
});

describe('claimMoveBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'claim-move-backlog-'));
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
  const opts = (dir: string, extra: Partial<ClaimMoveBacklogOptions> = {}): ClaimMoveBacklogOptions => ({
    repo: 'ashlrai/phantom', runsDir: dir, ashlarDir: join(home, 'ashlr'), authorityEvidence: [], ...extra,
  });

  /** The adverse ledger: an empty-majority move pair, a revert-heavy move pair, a healthy move pair and on-hint work. */
  const adverseLedger = (): string[] => {
    const rows: string[] = [];
    // claude → codex (resource_fit): 4 moved jobs, 3 recorded no-diff finishes — the empty bar.
    for (const [i, empty] of [true, true, true, false].entries()) {
      const job = `E${i + 1}`;
      rows.push(movedClaim(job, 'codex', 'claude', 'resource_fit'), finish(job, 'codex', empty), merged(job, 'codex'));
    }
    // claude → alpha (batch_session): 6 moved jobs, 2 standing reverts of 6 resolved — the reverted bar.
    for (const [i, verdict] of ['reverted', 'reverted', 'held', 'held', 'held', 'closed'].entries()) {
      const job = `R${i + 1}`;
      rows.push(movedClaim(job, 'alpha', 'claude', 'batch_session'), finish(job, 'alpha', false));
      rows.push(verdict === 'reverted' ? merged(job, 'alpha', { reverted: true }) : verdict === 'held' ? merged(job, 'alpha') : closed(job, 'alpha'));
    }
    // codex → claude (unknown_preference): 6 held merges, no empty finishes — healthy, never an item.
    for (let i = 1; i <= 6; i++) {
      const job = `H${i}`;
      rows.push(movedClaim(job, 'claude', 'codex', 'unknown_preference'), finish(job, 'claude', false), merged(job, 'claude'));
    }
    // On-hint claims record no override: their empty finishes and reverts join no cell.
    for (let i = 1; i <= 6; i++) {
      const job = `S${i}`;
      rows.push(onHintClaim(job, 'claude'), finish(job, 'claude', true), i <= 2 ? merged(job, 'claude', { reverted: true }) : merged(job, 'claude'));
    }
    return rows;
  };

  it('emits one item per adverse move cell with recorded evidence in the prompt', async () => {
    const dir = await runsDir('runs-hit', adverseLedger());
    const items = await claimMoveBacklogItems(opts(dir));
    expect(items).toHaveLength(2);
    const empty = items.find((i) => i.id.startsWith('claim-move-empty-'))!;
    const reverted = items.find((i) => i.id.startsWith('claim-move-reverted-'))!;
    expect(empty).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'claim-move-outcomes' });
    expect(reverted).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'claim-move-outcomes' });
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
    expect(empty!.title).toContain('claude');
    expect(empty!.title).toContain('codex');
    expect(empty!.prompt).toContain('no-diff');
    expect(empty!.prompt).toContain('empty=0.75(4 known)');
    expect(empty!.prompt).toContain('jobs=4');
    expect(empty!.prompt).toContain('reasons=resource_fit:4');
    expect(empty!.prompt).toContain('lane_override');
    expect(empty!.prompt).toContain('phm router outcomes');
    expect(empty!.prompt).toContain('no-change');
    // The prompt quotes the recorded adverse job ids as ledger pointers.
    expect(empty!.prompt).toContain('Recorded adverse job ids: E1, E2, E3');
    expect(empty!.prompt).toContain('grep metrics/jobs.jsonl');
    expect(reverted!.title).toContain('alpha');
    expect(reverted!.prompt).toContain('reverted');
    expect(reverted!.prompt).toContain('resolved=6');
    expect(reverted!.prompt).toContain('reverted=2');
    expect(reverted!.prompt).toContain('merge_rate=0.5(6 known)');
    expect(reverted!.prompt).toContain('reasons=batch_session:6');
    expect(reverted!.prompt).toContain('Recorded adverse job ids: R1, R2');
    // The healthy move pair and the on-hint cohort produce nothing: no
    // item names the codex → claude pair or quotes an on-hint job id.
    expect(items.some((i) => i.prompt.includes('codex → claude') || i.title.includes('codex → claude'))).toBe(false);
    expect(items.some((i) => /\bS[1-6]\b/.test(i.prompt))).toBe(false);
  });

  it('emits nothing below the bars, for another repository, or on a missing ledger', async () => {
    // Below every bar: 2 empty of 4 known, 1 revert of 6 resolved.
    const mild = await runsDir('runs-mild', [
      ...[1, 2, 3, 4].flatMap((i) => [
        movedClaim(`M${i}`, 'codex', 'claude', 'resource_fit'), finish(`M${i}`, 'codex', i <= 2), merged(`M${i}`, 'codex'),
      ]),
      ...[1, 2, 3, 4, 5, 6].flatMap((i) => [
        movedClaim(`N${i}`, 'alpha', 'claude', 'batch_session'), finish(`N${i}`, 'alpha', false),
        i === 1 ? merged(`N${i}`, 'alpha', { reverted: true }) : merged(`N${i}`, 'alpha'),
      ]),
    ]);
    expect(await claimMoveBacklogItems(opts(mild))).toEqual([]);

    const dir = await runsDir('runs-repo', adverseLedger());
    expect(await claimMoveBacklogItems(opts(dir, { repo: 'ashlrai/other' }))).toEqual([]);
    expect(await claimMoveBacklogItems(opts(dir, { repo: 'AshlrAI/Phantom' }))).toHaveLength(2);

    const empty = await runsDir('runs-empty');
    expect(await claimMoveBacklogItems(opts(empty))).toEqual([]);
    expect(await claimMoveBacklogItems(opts(join(home, 'no-such')))).toEqual([]);
    const notFile = join(home, 'runs-notfile');
    await mkdir(join(notFile, 'metrics', 'jobs.jsonl'), { recursive: true });
    expect(await claimMoveBacklogItems(opts(notFile))).toEqual([]);
  });

  it('honours the item limit and derives stable ids across refreshes', async () => {
    const dir = await runsDir('runs-many', adverseLedger());
    const o = opts(dir);
    const first = await claimMoveBacklogItems(o);
    const second = await claimMoveBacklogItems(o);
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    const limited = await claimMoveBacklogItems(opts(dir, { limit: 1 }));
    expect(limited).toHaveLength(1);
    expect(CLAIM_MOVE_BACKLOG_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('appends claim-move items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), adverseLedger().join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const moveItems = first.items.filter((i) => i.id.startsWith('claim-move-'));
    expect(moveItems).toHaveLength(2);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(moveItems)).toBe(2);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('claim-move-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('claim-move-'))).toHaveLength(2);
  });
});
