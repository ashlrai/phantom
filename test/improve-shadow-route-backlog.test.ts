import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldShadowJournal,
  SHADOW_ROUTE_MAX_ITEMS,
  SHADOW_ROUTE_MIN_DISAGREEMENTS,
  SHADOW_ROUTE_WINDOW_MS,
  shadowRouteBacklogItems,
  shadowRouteCells,
} from '../src/core/improve/shadow-route-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/** Fixed evaluation instant; fixture `at` stamps are ISO like recordShadowPolicyDecision writes. */
const NOW_MS = Date.parse('2026-11-23T12:00:00.000Z');
/** ISO timestamp `msAgo` milliseconds before NOW_MS. */
const iso = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString();

/** One advisory route.shadow.v1 record in the producer's shape; spec keys override the defaults. */
function shadowRow(atIso: string, spec: Record<string, unknown> = {}): string {
  return J({
    schema: 'route.shadow.v1',
    advisory: true,
    dispatched: false,
    at: atIso,
    policy: 'class-failure-avoidance',
    job: 'RQ-AAA1',
    repo: 'phantom',
    task_class: 'bug-fix',
    tier_hint: 'work',
    eligible_lanes: ['claude', 'codex'],
    live_lane: 'claude',
    shadow_lane: 'codex',
    disagreed: true,
    support_status: 'supported',
    reason_codes: ['task_class_failure_avoidance', 'no_escalation'],
    lane_stats: [],
    ...spec,
  });
}

/** n supported disagreements for one (repo, task_class) cell spread across `days` distinct UTC days. */
function disagreeSeries(days: number, perDay: number, spec: Record<string, unknown> = {}): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      rows.push(shadowRow(iso(d * DAY + i * HOUR), spec));
    }
  }
  return rows;
}

/** jobs.jsonl rows resolving the given job ids: 'fail' closes or reverts, 'good' merges, 'open' stays unresolved. */
function outcomeRows(jobs: Record<string, 'fail' | 'good' | 'open'>): string[] {
  const rows: string[] = [];
  for (const [job, kind] of Object.entries(jobs)) {
    if (kind === 'fail') rows.push(J({ job, state: 'CLOSED', ts: iso(HOUR) }));
    else if (kind === 'good') rows.push(J({ job, state: 'MERGED', ts: iso(HOUR) }));
    else rows.push(J({ job, ts: iso(HOUR) }));
  }
  return rows;
}

/** One fold cell by identity fields — the Map key's separator shape is an implementation detail. */
const cellAt = (
  fold: ReturnType<typeof foldShadowJournal>,
  repo: string,
  taskClass: string,
  workClass: string | null = null,
  policy = 'class-failure-avoidance',
) => [...fold.cells.values()].find((c) => c.policy === policy && c.repo === repo && c.task_class === taskClass && c.work_class === workClass);

describe('foldShadowJournal', () => {
  it('keeps only in-window route.shadow.v1 records of the producer contract', () => {
    const rows = [
      shadowRow(iso(0)),
      shadowRow(iso(HOUR)),
      // Wrong schema, wrong advisory/dispatched, unknown policy, bad repo, bad support, bad at, non-JSON.
      J({ ...JSON.parse(shadowRow(iso(0))), schema: 'other.v9' }),
      J({ ...JSON.parse(shadowRow(iso(0))), advisory: false }),
      J({ ...JSON.parse(shadowRow(iso(0))), dispatched: true }),
      shadowRow(iso(0), { policy: 'made-up-policy' }),
      shadowRow(iso(0), { repo: 'not a repo!' }),
      shadowRow(iso(0), { support_status: 'maybe' }),
      shadowRow('not a date'),
      'not json {"schema":"route.shadow.v1"',
      '',
      // Out-of-window and beyond the +300 s skew: skipped as non-evidence, not invalid.
      shadowRow(iso(SHADOW_ROUTE_WINDOW_MS + 10_000)),
      shadowRow(new Date(NOW_MS + 600_000).toISOString()),
    ].join('\n');
    const fold = foldShadowJournal(rows, NOW_MS, SHADOW_ROUTE_WINDOW_MS);
    expect(fold.records).toBe(2);
    // The wrong-schema row never reaches the parse — the schema prefilter
    // skips it silently; the seven route.shadow.v1 claimants that fail the
    // contract (advisory, dispatched, policy, repo, support, at, non-JSON)
    // all count invalid. Out-of-window/future rows are skipped, not invalid.
    expect(fold.invalidRows).toBe(7);
    expect(fold.cells.size).toBe(1);
  });

  it('counts only supported live!==shadow divergence as cell evidence', () => {
    const rows = [
      // Supported disagreement — counts.
      shadowRow(iso(0), { job: 'RQ-A1' }),
      // Stored disagreed flag is never trusted: recomputed live!==shadow rules.
      shadowRow(iso(HOUR), { job: 'RQ-A2', disagreed: false }),
      shadowRow(iso(2 * HOUR), { job: 'RQ-A3', disagreed: true, live_lane: 'codex', shadow_lane: 'codex' }),
      // Echo picks and empty candidate sets are not divergence.
      shadowRow(iso(3 * HOUR), { job: 'RQ-A4', support_status: 'insufficient_support', shadow_lane: 'claude' }),
      shadowRow(iso(4 * HOUR), { job: 'RQ-A5', support_status: 'no_candidates', shadow_lane: null, live_lane: 'claude' }),
      // A job-less record still counts as divergence but can never resolve.
      shadowRow(iso(5 * HOUR), { job: null }),
      // A different (repo, task_class) lands in its own cell.
      shadowRow(iso(6 * HOUR), { job: 'RQ-B1', repo: 'lexicon', task_class: 'feature' }),
    ].join('\n');
    const fold = foldShadowJournal(rows, NOW_MS, SHADOW_ROUTE_WINDOW_MS);
    expect(fold.records).toBe(7);
    const cell = cellAt(fold, 'phantom', 'bug-fix');
    // A1, A2 (stored disagreed:false but live!==shadow recomputes true) and
    // the job-less record count; A3's live===shadow, the insufficient_support
    // echo and the no_candidates null never do.
    expect(cell?.disagreements).toBe(3);
    expect(cell?.pending).toHaveLength(3);
    expect(cellAt(fold, 'lexicon', 'feature')?.disagreements).toBe(1);
  });

  it('scopes cells per policy — tune-weights and class-failure-avoidance never blend', () => {
    const rows = [
      // A valid tune-weights disagreement on the same (repo, task_class)
      // lands in its own cell: the feed's item text names that policy's
      // pick only.
      ...disagreeSeries(2, 2, { job: 'RQ-TW1', policy: 'tune-weights' }),
      shadowRow(iso(0), { job: 'RQ-C1' }),
    ].join('\n');
    const fold = foldShadowJournal(rows, NOW_MS, SHADOW_ROUTE_WINDOW_MS);
    // Every registered policy's valid in-window row counts as evidence.
    expect(fold.records).toBe(5);
    // Two cells on the same request shape — one per policy.
    expect(fold.cells.size).toBe(2);
    expect(cellAt(fold, 'phantom', 'bug-fix', null, 'class-failure-avoidance')?.disagreements).toBe(1);
    expect(cellAt(fold, 'phantom', 'bug-fix', null, 'tune-weights')?.disagreements).toBe(4);
    // A journal of only tune-weights rows still yields its own cell.
    const onlyTw = foldShadowJournal(
      disagreeSeries(2, 2, { job: 'RQ-TW2', policy: 'tune-weights' }).join('\n'),
      NOW_MS, SHADOW_ROUTE_WINDOW_MS,
    );
    expect(onlyTw.records).toBe(4);
    expect(onlyTw.cells.size).toBe(1);
    expect(cellAt(onlyTw, 'phantom', 'bug-fix', null, 'tune-weights')?.disagreements).toBe(4);
  });
});

describe('shadowRouteCells', () => {
  it('does not pool distinct work classes or legacy rows into a recurring adverse cell', () => {
    const rows = [
      ...disagreeSeries(2, 1, { job: 'RQ-B1', work_class: 'bulk' }),
      ...disagreeSeries(2, 1, { job: 'RQ-S1', work_class: 'standard' }),
      ...disagreeSeries(2, 1, { job: 'RQ-U1' }),
    ];
    const map = new Map(['RQ-B1', 'RQ-S1', 'RQ-U1'].map(job =>
      [job, { repo: 'phantom', merged: false, reverted: false }]));
    const fold = foldShadowJournal(rows.join('\n'), NOW_MS, SHADOW_ROUTE_WINDOW_MS);
    expect(fold.cells.size).toBe(3);
    expect(shadowRouteCells(fold, map)).toEqual([]);
  });

  it('keeps recurring work classes separate and rejects an explicitly mismatched outcome class', () => {
    const rows = [
      ...disagreeSeries(3, 1, { job: 'RQ-B1', work_class: 'bulk' }),
      ...disagreeSeries(3, 1, { job: 'RQ-S1', work_class: 'standard' }),
    ];
    const make = (work_class: string) => ({ repo: 'phantom', merged: false, reverted: false, work_class });
    const fold = foldShadowJournal(rows.join('\n'), NOW_MS, SHADOW_ROUTE_WINDOW_MS);
    const map = new Map([['RQ-B1', make('bulk')], ['RQ-S1', make('standard')]]);
    expect(shadowRouteCells(fold, map).map(c => [c.work_class, c.failures])).toEqual([
      ['bulk', 3], ['standard', 3],
    ]);
    map.set('RQ-S1', make('bulk'));
    expect(shadowRouteCells(fold, map).map(c => c.work_class)).toEqual(['bulk']);
  });
  const outcomes = (entries: Record<string, { merged: boolean | null; reverted: boolean | null; repo?: string | null }>) =>
    new Map(Object.entries(entries).map(([k, v]) => [k, { repo: null, ...v }]));

  it('emits only at the disagreement, day and adverse-failure bars', () => {
    // Below the disagreement bar.
    const few = foldShadowJournal(disagreeSeries(2, 1).join('\n'), NOW_MS, SHADOW_ROUTE_WINDOW_MS);
    expect(cellAt(few, 'phantom', 'bug-fix')!.disagreements).toBeLessThan(SHADOW_ROUTE_MIN_DISAGREEMENTS);
    expect(shadowRouteCells(few, outcomes({}))).toEqual([]);

    // One day only — a burst, not a pattern.
    const oneDay = foldShadowJournal(disagreeSeries(1, SHADOW_ROUTE_MIN_DISAGREEMENTS + 2).join('\n'), NOW_MS, SHADOW_ROUTE_WINDOW_MS);
    expect(cellAt(oneDay, 'phantom', 'bug-fix')!.days.size).toBe(1);
    expect(shadowRouteCells(oneDay, outcomes({}))).toEqual([]);

    // Recurring divergence but no resolved failures: quiet.
    const quiet = foldShadowJournal(disagreeSeries(3, 2).join('\n'), NOW_MS, SHADOW_ROUTE_WINDOW_MS);
    expect(shadowRouteCells(quiet, outcomes({}))).toEqual([]);
    expect(shadowRouteCells(quiet)).toEqual([]); // no outcome map at all — unknown stays unknown

    // Failures below the bar or below half of resolved: quiet.
    const thinFailures = foldShadowJournal(
      disagreeSeries(3, 2, { job: 'RQ-F1' }).concat(disagreeSeries(3, 2, { job: 'RQ-F2' })).join('\n'),
      NOW_MS, SHADOW_ROUTE_WINDOW_MS);
    const oneFailure = outcomes({ 'RQ-F1': { merged: false, reverted: null }, 'RQ-F2': { merged: true, reverted: null } });
    // 12 disagreements, resolved=2 (one per job id — wait: each job id appears on 6 records).
    // Every record joins the same outcome per job, so resolved=12, failures=6, goods=6 → exactly half → emits.
    const emitted = shadowRouteCells(thinFailures, oneFailure);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ policy: 'class-failure-avoidance', repo: 'phantom', task_class: 'bug-fix', disagreements: 12, resolved: 12, failures: 6, goods: 6, unresolved: 0 });

    const minority = outcomes({ 'RQ-F1': { merged: false, reverted: null }, 'RQ-F2': { merged: true, reverted: null }, 'RQ-F3': { merged: true, reverted: null } });
    const threeJobs = foldShadowJournal(
      disagreeSeries(2, 2, { job: 'RQ-F1' }).concat(disagreeSeries(2, 2, { job: 'RQ-F2' }), disagreeSeries(2, 2, { job: 'RQ-F3' })).join('\n'),
      NOW_MS, SHADOW_ROUTE_WINDOW_MS);
    // resolved=12, failures=4 (RQ-F1's 4 records), goods=8 → 4*2=8 < 12 → below the adverse bar.
    expect(shadowRouteCells(threeJobs, minority)).toEqual([]);
  });

  it('joins outcomes through the report repo-match guard and counts unresolved honestly', () => {
    const rows = [
      ...disagreeSeries(2, 2, { job: 'RQ-G1' }),
      ...disagreeSeries(2, 1, { job: 'RQ-G2' }),
      ...disagreeSeries(2, 1, { job: 'RQ-G3' }),
      shadowRow(iso(0), { job: 'RQ-G4', repo: 'phantom', task_class: 'bug-fix' }),
      shadowRow(iso(HOUR), { job: 'RQ-G5' }),
      // A different record repo lands in its own below-bar cell — never joins this one.
      shadowRow(iso(2 * HOUR), { job: 'RQ-G6', repo: 'otherrepo' }),
    ].join('\n');
    const fold = foldShadowJournal(rows, NOW_MS, SHADOW_ROUTE_WINDOW_MS);
    const cell = cellAt(fold, 'phantom', 'bug-fix')!;
    // G1×4 + G2×2 + G3×2 + G4 + G5 = 10 supported disagreements over 2 days;
    // the otherrepo row lands in its own below-bar cell.
    expect(cell.disagreements).toBe(10);
    const map = outcomes({
      'RQ-G1': { merged: false, reverted: null },   // failure ×4
      'RQ-G2': { merged: true, reverted: null },    // good ×2
      'RQ-G3': { merged: null, reverted: true },    // failure ×2 (reverted alone is failure)
      'RQ-G4': { merged: true, reverted: null, repo: 'lexicon' }, // repo mismatch → unresolved
      'RQ-G5': { merged: null, reverted: null },    // unresolved
      'RQ-G6': { merged: false, reverted: null },   // sits in the below-bar otherrepo cell — never reached
    });
    const cells = shadowRouteCells(fold, map);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      repo: 'phantom', task_class: 'bug-fix',
      disagreements: 10, resolved: 8, failures: 6, goods: 2, unresolved: 2,
    });
    expect(cells[0]!.days).toHaveLength(2);
  });
});

describe('shadowRouteBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'shadow-route-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose metrics/route.shadow.jsonl and metrics/jobs.jsonl carry the given rows. */
  async function runsDir(name: string, shadow: string[], jobs: string[] = []): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    await writeFile(join(dir, 'metrics', 'route.shadow.jsonl'), shadow.join('\n') + '\n');
    if (jobs.length > 0) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), jobs.join('\n') + '\n');
    return dir;
  }

  it('emits an item for a recurring adverse divergence cell', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-H1' }),
      ...disagreeSeries(3, 2, { job: 'RQ-H2' }),
      ...disagreeSeries(3, 1, { job: 'RQ-H3' }),
    ];
    const jobs = outcomeRows({ 'RQ-H1': 'fail', 'RQ-H2': 'fail', 'RQ-H3': 'good' });
    const dir = await runsDir('runs-cell', shadow, jobs);
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.id).toMatch(/^shadow-route-[0-9a-f]{16}$/);
    expect(item.title).toContain('phantom');
    expect(item.title).toContain('bug-fix');
    expect(item.prompt).toContain('route.shadow.jsonl');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).not.toContain('lower bound');
  });

  it('emits nothing for missing evidence, another repository, or below-bar cells', async () => {
    expect(await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: new Date(NOW_MS) })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: new Date(NOW_MS) })).toEqual([]);

    // A journal directory instead of a file.
    const notFile = join(home, 'runs-notfile');
    await mkdir(join(notFile, 'metrics', 'route.shadow.jsonl'), { recursive: true });
    expect(await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: notFile, now: new Date(NOW_MS) })).toEqual([]);

    // Recurring divergence but every pick resolves good — no adverse signal.
    const agreedWins = [
      ...disagreeSeries(3, 2, { job: 'RQ-W1' }),
      ...disagreeSeries(3, 2, { job: 'RQ-W2' }),
    ];
    const goodDir = await runsDir('runs-good', agreedWins, outcomeRows({ 'RQ-W1': 'good', 'RQ-W2': 'good' }));
    expect(await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: goodDir, now: new Date(NOW_MS) })).toEqual([]);
    expect(await shadowRouteBacklogItems({ repo: 'ashlrai/lexicon', runsDir: goodDir, now: new Date(NOW_MS) })).toEqual([]);
    expect(await shadowRouteBacklogItems({ repo: '', runsDir: goodDir, now: new Date(NOW_MS) })).toEqual([]);

    // Below the day bar: one burst day of divergence.
    const thin = await runsDir('runs-thin', disagreeSeries(1, SHADOW_ROUTE_MIN_DISAGREEMENTS + 4), outcomeRows({ 'RQ-AAA1': 'fail' }));
    expect(await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: thin, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-S1', repo: 'phantom', task_class: 'bug-fix' }),
      ...disagreeSeries(3, 2, { job: 'RQ-S2', repo: 'phantom', task_class: 'feature' }),
    ];
    const jobs = outcomeRows({ 'RQ-S1': 'fail', 'RQ-S2': 'fail' });
    const dir = await runsDir('runs-stable', shadow, jobs);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) };
    const first = await shadowRouteBacklogItems(opts);
    const second = await shadowRouteBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(2);
    expect(first.length).toBeLessThanOrEqual(SHADOW_ROUTE_MAX_ITEMS);
    const limited = await shadowRouteBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends shadow-route items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(join(runs, 'metrics'), { recursive: true });
      const shadow = [
        ...disagreeSeries(3, 2, { job: 'RQ-D1' }),
        ...disagreeSeries(3, 2, { job: 'RQ-D2' }),
      ];
      await writeFile(join(runs, 'metrics', 'route.shadow.jsonl'), shadow.join('\n') + '\n');
      await writeFile(join(runs, 'metrics', 'jobs.jsonl'), outcomeRows({ 'RQ-D1': 'fail', 'RQ-D2': 'fail' }).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const shadowItems = first.items.filter((i) => i.id.startsWith('shadow-route-'));
      expect(shadowItems).toHaveLength(1);
      expect(shadowItems[0]!.area).toBe('route-shadow');
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(shadowItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('shadow-route-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('shadow-route-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('emits tune-weights divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-TW1', policy: 'tune-weights' }),
      ...disagreeSeries(3, 2, { job: 'RQ-TW2', policy: 'tune-weights' }),
    ];
    const dir = await runsDir('runs-tw', shadow, outcomeRows({ 'RQ-TW1': 'fail', 'RQ-TW2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.id).toMatch(/^shadow-route-[0-9a-f]{16}$/);
    expect(item.title).toContain('tune-weights');
    expect(item.prompt).toContain('tune-weights shadow policy');
    expect(item.prompt).toContain('weight proposals');
    expect(item.prompt).toContain('router-weights.jsonl');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits tokens-per-merge divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-TK1', policy: 'tokens-per-merge' }),
      ...disagreeSeries(3, 2, { job: 'RQ-TK2', policy: 'tokens-per-merge' }),
    ];
    const dir = await runsDir('runs-tk', shadow, outcomeRows({ 'RQ-TK1': 'fail', 'RQ-TK2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.title).toContain('tokens-per-merge');
    expect(item.prompt).toContain('tokens-per-merge shadow policy');
    expect(item.prompt).toContain('tokens per merge');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits ci-first-pass divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-CI1', policy: 'ci-first-pass' }),
      ...disagreeSeries(3, 2, { job: 'RQ-CI2', policy: 'ci-first-pass' }),
    ];
    const dir = await runsDir('runs-ci', shadow, outcomeRows({ 'RQ-CI1': 'fail', 'RQ-CI2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.title).toContain('ci-first-pass');
    expect(item.prompt).toContain('ci-first-pass shadow policy');
    expect(item.prompt).toContain('CI first-pass rate');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits wall-time-per-merge divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-WT1', policy: 'wall-time-per-merge' }),
      ...disagreeSeries(3, 2, { job: 'RQ-WT2', policy: 'wall-time-per-merge' }),
    ];
    const dir = await runsDir('runs-wt', shadow, outcomeRows({ 'RQ-WT1': 'fail', 'RQ-WT2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.title).toContain('wall-time-per-merge');
    expect(item.prompt).toContain('wall-time-per-merge shadow policy');
    expect(item.prompt).toContain('wall_s');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits review-acceptance divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-RA1', policy: 'review-acceptance' }),
      ...disagreeSeries(3, 2, { job: 'RQ-RA2', policy: 'review-acceptance' }),
    ];
    const dir = await runsDir('runs-ra', shadow, outcomeRows({ 'RQ-RA1': 'fail', 'RQ-RA2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.title).toContain('review-acceptance');
    expect(item.prompt).toContain('review-acceptance shadow policy');
    expect(item.prompt).toContain('review accept rate');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits merge-latency divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-ML1', policy: 'merge-latency' }),
      ...disagreeSeries(3, 2, { job: 'RQ-ML2', policy: 'merge-latency' }),
    ];
    const dir = await runsDir('runs-ml', shadow, outcomeRows({ 'RQ-ML1': 'fail', 'RQ-ML2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.title).toContain('merge-latency');
    expect(item.prompt).toContain('merge-latency shadow policy');
    expect(item.prompt).toContain('ttm_s');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits empty-finish-rate divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-EF1', policy: 'empty-finish-rate' }),
      ...disagreeSeries(3, 2, { job: 'RQ-EF2', policy: 'empty-finish-rate' }),
    ];
    const dir = await runsDir('runs-ef', shadow, outcomeRows({ 'RQ-EF1': 'fail', 'RQ-EF2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.title).toContain('empty-finish-rate');
    expect(item.prompt).toContain('empty-finish-rate shadow policy');
    expect(item.prompt).toContain('empty-finish rate');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits merge-queue-friction divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-MQ1', policy: 'merge-queue-friction' }),
      ...disagreeSeries(3, 2, { job: 'RQ-MQ2', policy: 'merge-queue-friction' }),
    ];
    const dir = await runsDir('runs-mq', shadow, outcomeRows({ 'RQ-MQ1': 'fail', 'RQ-MQ2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.title).toContain('merge-queue-friction');
    expect(item.prompt).toContain('merge-queue-friction shadow policy');
    expect(item.prompt).toContain('merge-queue friction rate');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits review-load divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-RL1', policy: 'review-load' }),
      ...disagreeSeries(3, 2, { job: 'RQ-RL2', policy: 'review-load' }),
    ];
    const dir = await runsDir('runs-rl', shadow, outcomeRows({ 'RQ-RL1': 'fail', 'RQ-RL2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.title).toContain('review-load');
    expect(item.prompt).toContain('review-load shadow policy');
    expect(item.prompt).toContain('review-gate findings');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits launch-failure-rate divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-LF1', policy: 'launch-failure-rate' }),
      ...disagreeSeries(3, 2, { job: 'RQ-LF2', policy: 'launch-failure-rate' }),
    ];
    const dir = await runsDir('runs-lf', shadow, outcomeRows({ 'RQ-LF1': 'fail', 'RQ-LF2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.title).toContain('launch-failure-rate');
    expect(item.prompt).toContain('launch-failure-rate shadow policy');
    expect(item.prompt).toContain('launch-failure rate');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits provider-wall-rate divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-PW1', policy: 'provider-wall-rate' }),
      ...disagreeSeries(3, 2, { job: 'RQ-PW2', policy: 'provider-wall-rate' }),
    ];
    const dir = await runsDir('runs-pw', shadow, outcomeRows({ 'RQ-PW1': 'fail', 'RQ-PW2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.title).toContain('provider-wall-rate');
    expect(item.prompt).toContain('provider-wall-rate shadow policy');
    expect(item.prompt).toContain('provider-wall rate');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits empty-error-rate divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-EE1', policy: 'empty-error-rate' }),
      ...disagreeSeries(3, 2, { job: 'RQ-EE2', policy: 'empty-error-rate' }),
    ];
    const dir = await runsDir('runs-ee', shadow, outcomeRows({ 'RQ-EE1': 'fail', 'RQ-EE2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.title).toContain('empty-error-rate');
    expect(item.prompt).toContain('empty-error-rate shadow policy');
    expect(item.prompt).toContain('empty-error rate');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits pool-throttle-rate divergence as its own item naming the policy and its mechanism', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-PT1', policy: 'pool-throttle-rate' }),
      ...disagreeSeries(3, 2, { job: 'RQ-PT2', policy: 'pool-throttle-rate' }),
    ];
    const dir = await runsDir('runs-pt', shadow, outcomeRows({ 'RQ-PT1': 'fail', 'RQ-PT2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.title).toContain('pool-throttle-rate');
    expect(item.prompt).toContain('pool-throttle-rate shadow policy');
    expect(item.prompt).toContain('slot-throttle rate');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('no-change');
  });

  it('emits same-shape divergence of both policies as separate items with distinct stable ids', async () => {
    const shadow = [
      ...disagreeSeries(3, 2, { job: 'RQ-M1' }),
      ...disagreeSeries(3, 2, { job: 'RQ-M2', policy: 'tune-weights' }),
    ];
    const dir = await runsDir('runs-mixed', shadow, outcomeRows({ 'RQ-M1': 'fail', 'RQ-M2': 'fail' }));
    const items = await shadowRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(2);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
    const cfa = items.find((i) => i.title.includes('where shadow policy disagrees'));
    const tw = items.find((i) => i.title.includes('tune-weights'));
    expect(cfa).toBeDefined();
    expect(tw).toBeDefined();
    expect(cfa!.prompt).toContain('class-failure-avoidance shadow policy');
    expect(tw!.prompt).toContain('tune-weights shadow policy');
    // The class-failure-avoidance identity is the pre-policy one — items
    // queued before per-policy folding keep their ids.
    const sha = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 16);
    expect(cfa!.id).toBe(`shadow-route-${sha('phantom:bug-fix')}`);
  });
});
