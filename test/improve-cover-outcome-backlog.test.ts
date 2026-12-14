import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COVER_BACKLOG_MAX_ITEMS,
  COVER_MAX_EXAMPLES,
  COVER_MIN_DEAD,
  COVER_MIN_RESOLVED,
  coverOutcomeBacklogItems,
  coverOutcomeSignals,
  foldCoverOutcomeJobExamples,
  type CoverOutcomeBacklogOptions,
  type CoverOutcomeTally,
} from '../src/core/improve/cover-outcome-backlog.js';
import { foldCoverOutcomes } from '../src/core/router/cover-outcomes.js';
import { foldRouterOutcomes, type RouterOutcome } from '../src/core/router/outcomes.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/**
 * A jobs.jsonl row in the shape dispatchd's metric() writes: claim
 * gives the job its standing lane, dispatch_deferred carries the
 * keep-queued hold's recorded reason and repeatOf cover, an
 * outcome-phase DONE-NOOP row carries the terminal no-op's reason
 * and repeat_of cover, and phase MERGED/CLOSED rows carry the
 * standing merge verdict (reverted:true marks a merge the fleet
 * later undid). A cover job with only a claim records merged:null —
 * cover_open, never dead.
 */
const claim = (job: string, lane: string): string =>
  J({ event: 'claim', job, repo: 'phantom', lane, tier: 'work', model: 'synthetic-model' });
const defer = (job: string, reason: string, cover: string): string =>
  J({ event: 'dispatch_deferred', job, repo: 'phantom', lane: 'codex', reason, repeatOf: cover });
const noop = (job: string, reason: string, cover: string): string =>
  J({ event: 'outcome', state: 'DONE-NOOP', job, repo: 'phantom', lane: 'claude', reason, repeat_of: cover, launched: false });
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

const cell = (over: Partial<CoverOutcomeTally> = {}): CoverOutcomeTally => ({
  kind: 'defer', reason: 'duplicate-request',
  links: 0, self_links: 0, covers: 0, cover_known: 0, cover_absent: 0,
  cover_open: 0, cover_closed: 0, cover_held: 0, cover_reverted: 0,
  cover_resolved: 0, cover_merge_rate: null,
  ...over,
});

describe('foldCoverOutcomes over jobs-ledger rows', () => {
  it('folds dispatch_deferred and DONE-NOOP rows into cover cells joined to cover verdicts', () => {
    const cells = foldCoverOutcomes(foldRouterOutcomes([
      claim('D1', 'codex'), defer('D1', 'duplicate-request', 'C1'),
      claim('C1', 'codex'), merged('C1', 'codex'),
      claim('N1', 'claude'), noop('N1', 'recut-already-merged', 'C2'),
      claim('C2', 'codex'), closed('C2', 'codex'),
      // An active-attempt defer names the job itself — self-link, no cover verdict.
      claim('S1', 'codex'), defer('S1', 'active-attempt', 'S1'),
      merged('S1', 'codex'),
    ].join('\n')).outcomes);
    const byKey = new Map(cells.map((c) => [`${c.kind}:${c.reason}`, c]));
    expect(byKey.get('defer:duplicate-request')).toMatchObject({
      links: 1, self_links: 0, covers: 1, cover_known: 1, cover_resolved: 1, cover_held: 1,
    });
    expect(byKey.get('noop:recut-already-merged')).toMatchObject({
      links: 1, self_links: 0, covers: 1, cover_known: 1, cover_resolved: 1, cover_closed: 1,
    });
    expect(byKey.get('defer:active-attempt')).toMatchObject({
      links: 1, self_links: 1, covers: 0, cover_known: 0, cover_resolved: 0,
    });
  });
});

describe('coverOutcomeSignals', () => {
  it('fires dead only at the recurring-and-material bar', () => {
    // 3 dead of 6 resolved: recurring and a third — fires.
    expect(coverOutcomeSignals(cell({ cover_resolved: COVER_MIN_RESOLVED, cover_held: 3, cover_closed: 2, cover_reverted: 1 })).dead).toBe(true);
    // Exactly at the bar — 2 dead of 6 resolved — still fires.
    expect(coverOutcomeSignals(cell({ cover_resolved: COVER_MIN_RESOLVED, cover_held: 4, cover_closed: 1, cover_reverted: 1 })).dead).toBe(true);
    // One fewer resolved verdict or one fewer dead cover never fires.
    expect(coverOutcomeSignals(cell({ cover_resolved: COVER_MIN_RESOLVED - 1, cover_held: 3, cover_closed: 2, cover_reverted: 1 })).dead).toBe(false);
    expect(coverOutcomeSignals(cell({ cover_resolved: COVER_MIN_RESOLVED, cover_held: 5, cover_closed: 1, cover_reverted: 0 })).dead).toBe(false);
    // Dead below a third of resolved is ordinary attrition.
    expect(coverOutcomeSignals(cell({ cover_resolved: 9, cover_held: 7, cover_closed: 1, cover_reverted: 1 })).dead).toBe(false);
    // Absent and open covers are unknown/pending, never dead.
    expect(coverOutcomeSignals(cell({ cover_absent: 9, cover_open: 3 })).dead).toBe(false);
    expect(coverOutcomeSignals(cell({})).dead).toBe(false);
  });
});

describe('foldCoverOutcomeJobExamples', () => {
  it('collects each cell\'s dead cover ids and excludes self-links, open and absent covers', () => {
    const examples = foldCoverOutcomeJobExamples([
      // defer/duplicate-request cites four covers: two dead, one held, one open.
      outcome('D1', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C1' }),
      outcome('D2', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C2' }),
      outcome('D3', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C3' }),
      outcome('D4', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C4' }),
      outcome('C1', { merged: false }),
      outcome('C2', { merged: true, reverted: true }),
      outcome('C3', { merged: true }),
      outcome('C4', { merged: null }),
      // A cover absent from the outcome set is unknown, never named.
      outcome('D5', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'GHOST' }),
      // noop/recut-already-merged cites one dead cover.
      outcome('N1', { noop: true, noop_reason: 'recut-already-merged', noop_repeat_of: 'C5' }),
      outcome('C5', { merged: false }),
      // The same dead cover cited twice names once.
      outcome('N2', { noop: true, noop_reason: 'recut-already-merged', noop_repeat_of: 'C5' }),
      // An active-attempt self-link is the job itself, never a cover.
      outcome('S1', { deferred: true, defer_reason: 'active-attempt', defer_repeat_of: 'S1', merged: false }),
      // Verdicts without a recorded cover join no list.
      outcome('P1', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: null, merged: false }),
      // A deferred:false outcome's stale-looking fields join nothing.
      outcome('X1', { deferred: false, defer_reason: 'duplicate-request', defer_repeat_of: 'C1' }),
    ]);
    expect(examples.get('defer\nduplicate-request')).toEqual(['C1', 'C2']);
    expect(examples.get('noop\nrecut-already-merged')).toEqual(['C5']);
    expect(examples.has('defer\nactive-attempt')).toBe(false);
    expect(examples.size).toBe(2);
  });

  it('caps each list at COVER_MAX_EXAMPLES in first-seen order and skips unsafe ids', () => {
    const outcomes = [
      outcome('bad id', { merged: false }),
      ...Array.from({ length: COVER_MAX_EXAMPLES + 2 }, (_, i) =>
        outcome(`C${i + 1}`, { merged: false })),
      // Unsafe-shaped cover ids still count in the tallies, never named.
      outcome('D1', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'bad id' }),
      outcome('D2', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C1' }),
      outcome('D3', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C2' }),
      outcome('D4', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C3' }),
      outcome('D5', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'C4' }),
    ];
    const ex = foldCoverOutcomeJobExamples(outcomes).get('defer\nduplicate-request')!;
    expect(ex).toHaveLength(COVER_MAX_EXAMPLES);
    expect(ex).toEqual(['C1', 'C2', 'C3']);
  });
});

describe('coverOutcomeBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'cover-outcome-backlog-'));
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
  const opts = (dir: string, extra: Partial<CoverOutcomeBacklogOptions> = {}): CoverOutcomeBacklogOptions => ({
    repo: 'ashlrai/phantom', runsDir: dir, ashlarDir: join(home, 'ashlr'), authorityEvidence: [], ...extra,
  });

  /**
   * The adverse ledger: a defer/duplicate-request cell whose seven
   * cited covers resolve 3 held / 2 closed / 1 reverted / 1 open —
   * 3 dead of 6 resolved, the bar — and a noop/recut-already-merged
   * cell whose six cited covers resolve 3 held / 2 closed / 1
   * reverted — 3 dead of 6 resolved. Beside them a healthy
   * defer/recut-in-flight cell (all held), a below-bar
   * noop/already-merged cell (1 dead of 6), an absent-cover cell
   * (ghost covers, unknown never dead) and self-link defers.
   */
  const adverseLedger = (): string[] => {
    const rows: string[] = [];
    // defer/duplicate-request: D1..D7 cite C1..C7.
    const deferCovers: Array<[string, 'held' | 'closed' | 'reverted' | 'open']> = [
      ['C1', 'held'], ['C2', 'held'], ['C3', 'held'], ['C4', 'closed'], ['C5', 'closed'], ['C6', 'reverted'], ['C7', 'open'],
    ];
    for (const [i, [cover, verdict]] of deferCovers.entries()) {
      const job = `D${i + 1}`;
      rows.push(claim(job, 'codex'), defer(job, 'duplicate-request', cover));
      rows.push(claim(cover, 'codex'));
      if (verdict === 'held') rows.push(merged(cover, 'codex'));
      else if (verdict === 'closed') rows.push(closed(cover, 'codex'));
      else if (verdict === 'reverted') rows.push(merged(cover, 'codex', { reverted: true }));
    }
    // noop/recut-already-merged: N1..N6 cite C8..C13.
    const noopCovers: Array<[string, 'held' | 'closed' | 'reverted']> = [
      ['C8', 'held'], ['C9', 'held'], ['C10', 'held'], ['C11', 'closed'], ['C12', 'closed'], ['C13', 'reverted'],
    ];
    for (const [i, [cover, verdict]] of noopCovers.entries()) {
      const job = `N${i + 1}`;
      rows.push(claim(job, 'claude'), noop(job, 'recut-already-merged', cover));
      rows.push(claim(cover, 'codex'));
      rows.push(verdict === 'held' ? merged(cover, 'codex') : verdict === 'closed' ? closed(cover, 'codex') : merged(cover, 'codex', { reverted: true }));
    }
    // defer/recut-in-flight: six held covers — healthy, never an item.
    for (let i = 1; i <= 6; i++) {
      const cover = `H${i}`;
      rows.push(claim(`T${i}`, 'codex'), defer(`T${i}`, 'recut-in-flight', cover), claim(cover, 'codex'), merged(cover, 'codex'));
    }
    // noop/already-merged: six covers, one closed — below the dead bar.
    for (let i = 1; i <= 6; i++) {
      const cover = `M${i}`;
      rows.push(claim(`U${i}`, 'claude'), noop(`U${i}`, 'already-merged', cover), claim(cover, 'codex'));
      rows.push(i === 1 ? closed(cover, 'codex') : merged(cover, 'codex'));
    }
    // noop/target_pr_merged: six ghost covers with no rows — cover_absent,
    // unknown never counts as dead.
    for (let i = 1; i <= 6; i++) {
      rows.push(claim(`V${i}`, 'claude'), noop(`V${i}`, 'target_pr_merged', `GHOST${i}`));
    }
    // active-attempt self-links: the cover is the job itself.
    rows.push(claim('S1', 'codex'), defer('S1', 'active-attempt', 'S1'), merged('S1', 'codex'));
    rows.push(claim('S2', 'claude'), noop('S2', 'recut-already-merged', 'S2'));
    return rows;
  };

  it('emits one item per adverse cover cell with recorded evidence in the prompt', async () => {
    const dir = await runsDir('runs-hit', adverseLedger());
    const items = await coverOutcomeBacklogItems(opts(dir));
    expect(items).toHaveLength(2);
    const deferItem = items.find((i) => i.id.startsWith('cover-outcome-dead-') && i.title.includes('duplicate-request'))!;
    const noopItem = items.find((i) => i.id.startsWith('cover-outcome-dead-') && i.title.includes('recut-already-merged'))!;
    expect(deferItem).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'cover-outcomes' });
    expect(noopItem).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'cover-outcomes' });
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
    expect(deferItem!.title).toContain('Keep-queued holds');
    expect(deferItem!.prompt).toContain('duplicate-request');
    expect(deferItem!.prompt).toContain('cover_resolved=6');
    expect(deferItem!.prompt).toContain('cover_closed=2');
    expect(deferItem!.prompt).toContain('cover_held=3');
    expect(deferItem!.prompt).toContain('cover_reverted=1');
    expect(deferItem!.prompt).toContain('cover_open=1');
    expect(deferItem!.prompt).toContain('cover_merge_rate=0.5(6 known)');
    expect(deferItem!.prompt).toContain('defer_repeat_of');
    expect(deferItem!.prompt).toContain('phm router outcomes');
    expect(deferItem!.prompt).toContain('no-change');
    // The prompt quotes the recorded dead cover ids as ledger pointers.
    expect(deferItem!.prompt).toContain('Recorded dead-cover job ids: C4, C5, C6');
    expect(deferItem!.prompt).toContain('grep metrics/jobs.jsonl');
    expect(noopItem!.title).toContain('Terminal no-ops');
    expect(noopItem!.prompt).toContain('recut-already-merged');
    expect(noopItem!.prompt).toContain('cover_resolved=6');
    expect(noopItem!.prompt).toContain('noop_repeat_of');
    expect(noopItem!.prompt).toContain('Recorded dead-cover job ids: C11, C12, C13');
    // The healthy, below-bar, absent-cover and self-link cohorts produce
    // nothing: no item names their reasons or quotes their cover ids.
    expect(items.some((i) => i.prompt.includes('recut-in-flight') || i.title.includes('recut-in-flight'))).toBe(false);
    expect(items.some((i) => i.prompt.includes('already-merged') && !i.prompt.includes('recut-already-merged'))).toBe(false);
    expect(items.some((i) => i.prompt.includes('target_pr_merged'))).toBe(false);
    expect(items.some((i) => /\bGHOST\d\b/.test(i.prompt))).toBe(false);
    expect(items.some((i) => /\bS[12]\b/.test(i.prompt))).toBe(false);
  });

  it('emits nothing below the bars, for another repository, or on a missing ledger', async () => {
    // Below every bar: one dead cover of six resolved per cell.
    const mild = await runsDir('runs-mild', [
      ...[1, 2, 3, 4, 5, 6].flatMap((i) => [
        claim(`A${i}`, 'codex'), defer(`A${i}`, 'duplicate-request', `X${i}`),
        claim(`X${i}`, 'codex'), i === 1 ? closed(`X${i}`, 'codex') : merged(`X${i}`, 'codex'),
      ]),
      ...[1, 2, 3, 4, 5, 6].flatMap((i) => [
        claim(`B${i}`, 'claude'), noop(`B${i}`, 'recut-already-merged', `Y${i}`),
        claim(`Y${i}`, 'codex'), i === 1 ? closed(`Y${i}`, 'codex') : merged(`Y${i}`, 'codex'),
      ]),
    ]);
    expect(await coverOutcomeBacklogItems(opts(mild))).toEqual([]);

    const dir = await runsDir('runs-repo', adverseLedger());
    expect(await coverOutcomeBacklogItems(opts(dir, { repo: 'ashlrai/other' }))).toEqual([]);
    expect(await coverOutcomeBacklogItems(opts(dir, { repo: 'AshlrAI/Phantom' }))).toHaveLength(2);

    const empty = await runsDir('runs-empty');
    expect(await coverOutcomeBacklogItems(opts(empty))).toEqual([]);
    expect(await coverOutcomeBacklogItems(opts(join(home, 'no-such')))).toEqual([]);
    const notFile = join(home, 'runs-notfile');
    await mkdir(join(notFile, 'metrics', 'jobs.jsonl'), { recursive: true });
    expect(await coverOutcomeBacklogItems(opts(notFile))).toEqual([]);
  });

  it('honours the item limit and derives stable ids across refreshes', async () => {
    const dir = await runsDir('runs-many', adverseLedger());
    const o = opts(dir);
    const first = await coverOutcomeBacklogItems(o);
    const second = await coverOutcomeBacklogItems(o);
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    const limited = await coverOutcomeBacklogItems(opts(dir, { limit: 1 }));
    expect(limited).toHaveLength(1);
    expect(COVER_BACKLOG_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('appends cover-outcome items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), adverseLedger().join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const coverItems = first.items.filter((i) => i.id.startsWith('cover-outcome-'));
    expect(coverItems).toHaveLength(2);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(coverItems)).toBe(2);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('cover-outcome-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('cover-outcome-'))).toHaveLength(2);
  });
});
