import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseRepoReapLog,
  parseRepoReapReport,
  REPO_REAP_COVERAGE_MIN_CLONES,
  REPO_REAP_LOG_RELATIVE,
  REPO_REAP_STATE_RELATIVE,
  REPO_REAP_STRANDED_MIN_RUNS,
  repoReapBacklogItems,
  splitRepoReapRemainder,
} from '../src/core/improve/repo-reap-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-12-13T12:00:00.000Z');
const NOW = new Date(NOW_MS);
/** The writer's epoch-seconds ts `msAgo` before NOW_MS. */
const epochSec = (msAgo: number): number => (NOW_MS - msAgo) / 1000;

/** A repo-reap.v1 report body in the writer's shape. */
function reportBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 'repo-reap.v1',
    mode: 'dry-run',
    ts: epochSec(1_800_000),
    platform: 'darwin',
    roots: { worktree_roots: ['/wt'], clone_roots: ['/clones'], cache_roots: [], log_roots: [] },
    rejected_roots: [],
    cwd_inventory: 'ok',
    diskguard: { floor_gb: 100.0, free_gb: 250.4, below_floor: false },
    counts: { reaped: 0, would_reap: 2, held: 1, refused: 0 },
    bytes: 12_345,
    actions: [
      { kind: 'worktree', path: '/wt/job-a', action: 'would-reap', reason: 'merged', bytes: 12_345, unpushed: 0, publish: null, stashes_kept_in_repo: 0 },
    ],
    ...overrides,
  });
}

/** One action line in the writer's `'  %-9s %-9s %s %s'` shape. */
function actionLine(kind: string, action: string, path: string, reason: string): string {
  return `  ${kind.padEnd(9)} ${action.padEnd(9)} ${path} ${reason}`;
}

/** One run block: the writer's summary line plus its action lines. */
function runBlock(tallies: { reaped?: number; would?: number; held?: number; refused?: number; mb?: number }, actions: string[] = []): string {
  const r = tallies.reaped ?? 0;
  const w = tallies.would ?? 0;
  const h = tallies.held ?? actions.filter((l) => l.includes(' hold ')).length;
  const f = tallies.refused ?? actions.filter((l) => l.includes(' refused ')).length;
  const mb = tallies.mb ?? 12.3;
  return [
    `repo-reap dry-run: ${r} reaped, ${w} would-reap, ${h} held, ${f} refused, ${mb} MB`,
    ...actions,
  ].join('\n');
}

/** `n` run blocks, each carrying the given action lines (same lines every run). */
function repeatedRuns(n: number, actions: string[], tallies?: Parameters<typeof runBlock>[0]): string {
  return Array.from({ length: n }, () => runBlock(tallies ?? {}, actions)).join('\n') + '\n';
}

describe('parseRepoReapReport', () => {
  it('parses the writer\'s full document and converts ts to ms', () => {
    const parsed = parseRepoReapReport(reportBody({
      rejected_roots: [{ root: '/too/broad', reason: 'too-broad' }],
      actions: [
        { kind: 'clone', path: '/clones/dup', action: 'hold', reason: 'has-worktrees', bytes: null, unpushed: 3, publish: 'would-push 3 commits', stashes_kept_in_repo: 0 },
        { kind: 'cache', path: '/cache/x', action: 'refused', reason: 'protected-or-symlink /cache/x' },
      ],
    }), NOW_MS);
    expect(parsed.state).toBe('healthy');
    if (parsed.state !== 'healthy') return;
    const r = parsed.report;
    expect(r.mode).toBe('dry-run');
    expect(r.tsMs).toBe(epochSec(1_800_000) * 1000);
    expect(r.cwdInventory).toBe('ok');
    expect(r.rejectedRoots).toEqual([{ root: '/too/broad', reason: 'too-broad' }]);
    expect(r.reaped).toBe(0);
    expect(r.wouldReap).toBe(2);
    expect(r.held).toBe(1);
    expect(r.refused).toBe(0);
    expect(r.bytes).toBe(12_345);
    expect(r.freeGb).toBe(250.4);
    expect(r.belowFloor).toBe(false);
    expect(r.actions).toHaveLength(2);
    expect(r.actions[0]).toMatchObject({ kind: 'clone', path: '/clones/dup', action: 'hold', reason: 'has-worktrees' });
    expect(r.actions[1]).toMatchObject({ kind: 'cache', action: 'refused', reason: 'protected-or-symlink /cache/x' });
    expect(r.droppedActions).toBe(0);
    expect(r.droppedRoots).toBe(0);
  });

  it('reads absent optional members as absent evidence, never zero', () => {
    const parsed = parseRepoReapReport(JSON.stringify({ schema: 'repo-reap.v1' }), NOW_MS);
    expect(parsed.state).toBe('healthy');
    if (parsed.state !== 'healthy') return;
    const r = parsed.report;
    expect(r.tsMs).toBeNull();
    expect(r.mode).toBeNull();
    expect(r.cwdInventory).toBeNull();
    expect(r.reaped).toBeNull();
    expect(r.held).toBeNull();
    expect(r.bytes).toBeNull();
    expect(r.freeGb).toBeNull();
    expect(r.belowFloor).toBeNull();
    expect(r.rejectedRoots).toEqual([]);
    expect(r.actions).toEqual([]);
  });

  it('drops malformed action and rejected-root entries while keeping the file healthy', () => {
    const parsed = parseRepoReapReport(reportBody({
      rejected_roots: [
        { root: '/ok-root', reason: 'too-broad' },
        { reason: 'no root field' },
        'not-an-object',
      ],
      actions: [
        { kind: 'worktree', path: '/wt/a', action: 'hold', reason: 'dirty' },
        { kind: 'worktree', path: '/wt/b' },               // no action
        { path: '/wt/c', action: 'hold', reason: 'dirty' }, // no kind
        'junk',
        { kind: 'clone', path: '/clones/x', action: 'hold' }, // no reason → null
      ],
    }), NOW_MS);
    expect(parsed.state).toBe('healthy');
    if (parsed.state !== 'healthy') return;
    expect(parsed.report.rejectedRoots).toEqual([{ root: '/ok-root', reason: 'too-broad' }]);
    expect(parsed.report.droppedRoots).toBe(2);
    expect(parsed.report.actions).toHaveLength(2);
    expect(parsed.report.actions[0]).toMatchObject({ path: '/wt/a', reason: 'dirty' });
    expect(parsed.report.actions[1]).toMatchObject({ path: '/clones/x', reason: null });
    expect(parsed.report.droppedActions).toBe(3);
  });

  it('flags corrupt JSON, non-object tops, schema drift and wrongly-typed present fields', () => {
    expect(parseRepoReapReport('not json{', NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport('[1,2,3]', NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport('"text"', NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport('{"schema":"other.v9"}', NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport(reportBody({ counts: 'many' }), NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport(reportBody({ counts: { held: 'lots' } }), NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport(reportBody({ counts: { held: -1 } }), NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport(reportBody({ counts: { held: 1.5 } }), NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport(reportBody({ actions: {} }), NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport(reportBody({ rejected_roots: 'none' }), NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport(reportBody({ cwd_inventory: 42 }), NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport(reportBody({ diskguard: [] }), NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport(reportBody({ diskguard: { below_floor: 'yes' } }), NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport(reportBody({ ts: 'yesterday' }), NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport(reportBody({ ts: epochSec(-120_000) }), NOW_MS).state).toBe('corrupt');
    expect(parseRepoReapReport(reportBody({ bytes: 'lots' }), NOW_MS).state).toBe('corrupt');
  });
});

describe('splitRepoReapRemainder / parseRepoReapLog', () => {
  it('splits exact, prefix and dynamic-tail reasons; returns null when nothing matches', () => {
    expect(splitRepoReapRemainder('/wt/job-a dirty')).toEqual({ path: '/wt/job-a', reason: 'dirty' });
    expect(splitRepoReapRemainder('/cache/x tool-running bun,npm')).toEqual({ path: '/cache/x', reason: 'tool-running bun,npm' });
    expect(splitRepoReapRemainder('/wt/a git-status-failed')).toEqual({ path: '/wt/a', reason: 'git-status-failed' });
    expect(splitRepoReapRemainder('/clones/d duplicate-of /clones/canon')).toEqual({ path: '/clones/d', reason: 'duplicate-of /clones/canon' });
    expect(splitRepoReapRemainder('/x protected-or-symlink /x')).toEqual({ path: '/x', reason: 'protected-or-symlink /x' });
    expect(splitRepoReapRemainder('/wt/a unusual-common-dir')).toEqual({ path: '/wt/a', reason: 'unusual-common-dir' });
    expect(splitRepoReapRemainder('/wt/a')).toBeNull();
    expect(splitRepoReapRemainder('/wt/a some-future-reason')).toBeNull();
  });

  it('parses run blocks, attaches actions to the open block and ignores noise', () => {
    const text = [
      'preamble noise before any summary',
      runBlock({ would: 1, held: 1 }, [actionLine('worktree', 'would-reap', '/wt/a', 'merged'), actionLine('worktree', 'hold', '/wt/b', 'dirty')]),
      'Traceback (most recent call last):',
      '  File "repo_reap.py", line 1, in <module>',
      runBlock({ would: 2 }, [actionLine('clone', 'would-reap', '/clones/d', 'duplicate-of /clones/canon')]),
      'repo-reap already running',
    ].join('\n') + '\n';
    const runs = parseRepoReapLog(text);
    expect(runs).toHaveLength(2);
    expect(runs[0]!.mode).toBe('dry-run');
    expect(runs[0]!.wouldReap).toBe(1);
    expect(runs[0]!.held).toBe(1);
    expect(runs[0]!.actions).toHaveLength(2);
    expect(runs[0]!.actions[1]).toMatchObject({ kind: 'worktree', action: 'hold', path: '/wt/b', reason: 'dirty' });
    expect(runs[1]!.actions[0]).toMatchObject({ kind: 'clone', action: 'would-reap', reason: 'duplicate-of /clones/canon' });
  });
});

describe('repoReapBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'repo-reap-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose queue/ carries the given report and log contents (null = absent). */
  async function runsDir(name: string, state: string | null | 'directory', log: string | null): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'queue'), { recursive: true });
    if (state === 'directory') {
      await mkdir(join(dir, REPO_REAP_STATE_RELATIVE), { recursive: true });
    } else if (state !== null) {
      await writeFile(join(dir, REPO_REAP_STATE_RELATIVE), state);
    }
    if (log !== null) await writeFile(join(dir, REPO_REAP_LOG_RELATIVE), log);
    return dir;
  }

  it('emits the blind cell when the cwd/proc inventory keeps failing', async () => {
    const report = reportBody({
      cwd_inventory: 'cwd-inventory-unavailable',
      counts: { reaped: 0, would_reap: 0, held: 4, refused: 0 },
      actions: [
        { kind: 'worktree', path: '/wt/a', action: 'hold', reason: 'cwd-inventory-unavailable' },
        { kind: 'clone', path: '/clones/b', action: 'hold', reason: 'cwd-inventory-unavailable' },
      ],
    });
    const log = repeatedRuns(4, [actionLine('worktree', 'hold', '/wt/a', 'cwd-inventory-unavailable')], { held: 1 });
    const dir = await runsDir('runs-blind', report, log);
    const items = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const blind = items.filter((i) => i.id.includes('-blind-'));
    expect(blind).toHaveLength(1);
    expect(blind[0]).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'repo-reap' });
    expect(validBacklogItem(blind[0])).not.toBeNull();
    expect(blind[0]!.prompt).toContain('cwd-inventory-unavailable');
    expect(blind[0]!.prompt).toContain('lsof');
    expect(blind[0]!.prompt).toContain('repo-reap.log');
    // Blind holds are owned by this cell — they never also count as stranded.
    expect(items.filter((i) => i.id.includes('-stranded-'))).toHaveLength(0);
  });

  it('does not emit blind below the recorded-run recurrence bar', async () => {
    const report = reportBody({ cwd_inventory: 'cwd-inventory-unavailable', actions: [] });
    const log = repeatedRuns(2, [actionLine('worktree', 'hold', '/wt/a', 'cwd-inventory-unavailable')], { held: 1 });
    const dir = await runsDir('runs-blind-few', report, log);
    const items = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.filter((i) => i.id.includes('-blind-'))).toHaveLength(0);
  });

  it('emits blind from the log alone when the report is absent or corrupt', async () => {
    const log = repeatedRuns(3, [actionLine('clone', 'hold', '/clones/b', 'process-list-unavailable')], { held: 1 });
    const dir = await runsDir('runs-blind-log', null, log);
    const items = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.filter((i) => i.id.includes('-blind-'))).toHaveLength(1);
    const corruptDir = await runsDir('runs-blind-corrupt', '{bad json', log);
    const corruptItems = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: corruptDir, now: NOW });
    expect(corruptItems.filter((i) => i.id.includes('-blind-'))).toHaveLength(1);
    expect(corruptItems.filter((i) => i.id.includes('-corrupt-'))).toHaveLength(1);
  });

  it('emits the publish cell on recurring publish-family holds (live-mode records)', async () => {
    const report = reportBody({
      mode: 'live',
      counts: { reaped: 0, would_reap: 0, held: 2, refused: 0 },
      actions: [
        { kind: 'worktree', path: '/wt/a', action: 'hold', reason: 'publish-failed' },
        { kind: 'clone', path: '/clones/b', action: 'hold', reason: 'publisher-unavailable' },
      ],
    });
    const log = repeatedRuns(3, [actionLine('worktree', 'hold', '/wt/a', 'publish-failed')], { held: 1 });
    const dir = await runsDir('runs-publish', report, log);
    const items = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const publish = items.filter((i) => i.id.includes('-publish-'));
    expect(publish).toHaveLength(1);
    expect(validBacklogItem(publish[0])).not.toBeNull();
    expect(publish[0]!.prompt).toContain('publish-failed');
    expect(publish[0]!.prompt).toContain('publish.sh');
    expect(publish[0]!.prompt).toContain('live-mode');
    // Publish holds are owned by this cell — never stranded.
    expect(items.filter((i) => i.id.includes('-stranded-'))).toHaveLength(0);
  });

  it('does not emit publish below the recorded-run bar', async () => {
    const report = reportBody({ mode: 'live', actions: [{ kind: 'worktree', path: '/wt/a', action: 'hold', reason: 'publish-failed' }] });
    const log = repeatedRuns(2, [actionLine('worktree', 'hold', '/wt/a', 'publish-failed')], { held: 1 });
    const dir = await runsDir('runs-publish-few', report, log);
    const items = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.filter((i) => i.id.includes('-publish-'))).toHaveLength(0);
  });

  it('emits the coverage cell when permanent clone holds reach the snapshot bar', async () => {
    const report = reportBody({
      counts: { reaped: 0, would_reap: 0, held: 3, refused: 0 },
      actions: [
        { kind: 'clone', path: '/clones/a', action: 'hold', reason: 'no-canonical' },
        { kind: 'clone', path: '/clones/b', action: 'hold', reason: 'has-worktrees' },
        { kind: 'clone', path: '/clones/c', action: 'hold', reason: 'stash-unpublished' },
        { kind: 'clone', path: '/clones/d', action: 'hold', reason: 'dirty' }, // not a coverage reason
        { kind: 'worktree', path: '/wt/e', action: 'hold', reason: 'no-canonical' }, // right reason, wrong kind
      ],
    });
    const dir = await runsDir('runs-coverage', report, null);
    const items = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const coverage = items.filter((i) => i.id.includes('-coverage-'));
    expect(coverage).toHaveLength(1);
    expect(validBacklogItem(coverage[0])).not.toBeNull();
    expect(coverage[0]!.prompt).toContain('3');
    expect(coverage[0]!.prompt).toContain('no-canonical');
    expect(coverage[0]!.prompt).toContain('stash-unpublished');
    expect(coverage[0]!.prompt).toContain('/clones/a');
    // The dirty clone hold and the worktree hold are not coverage evidence.
    expect(items).toHaveLength(1);
  });

  it('does not emit coverage below the clone bar', async () => {
    const report = reportBody({
      actions: [
        { kind: 'clone', path: '/clones/a', action: 'hold', reason: 'no-canonical' },
        { kind: 'clone', path: '/clones/b', action: 'hold', reason: 'has-worktrees' },
      ],
    });
    const dir = await runsDir('runs-coverage-few', report, null);
    const items = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.filter((i) => i.id.includes('-coverage-'))).toHaveLength(0);
    expect(REPO_REAP_COVERAGE_MIN_CLONES).toBe(3);
  });

  it('emits the stranded cell for signatures streaking the retained tail', async () => {
    const dirty = actionLine('worktree', 'hold', '/wt/stuck', 'dirty');
    const claimed = actionLine('build', 'hold', '/repo/dist', 'claimed');
    const routine = actionLine('worktree', 'hold', '/wt/main', 'default-branch');
    const log = repeatedRuns(REPO_REAP_STRANDED_MIN_RUNS, [dirty, claimed, routine], { held: 3 });
    const dir = await runsDir('runs-stranded', null, log);
    const items = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const stranded = items.filter((i) => i.id.includes('-stranded-'));
    expect(stranded).toHaveLength(1);
    expect(validBacklogItem(stranded[0])).not.toBeNull();
    expect(stranded[0]!.prompt).toContain('/wt/stuck dirty');
    expect(stranded[0]!.prompt).toContain('/repo/dist claimed');
    expect(stranded[0]!.prompt).toContain(`${REPO_REAP_STRANDED_MIN_RUNS} consecutive recorded run`);
    expect(stranded[0]!.prompt).toContain('30-minute');
    // The routine default-branch hold never counts as stranded evidence.
    expect(stranded[0]!.prompt).not.toContain('default-branch');
    expect(items).toHaveLength(1);
  });

  it('does not emit stranded below the consecutive-run bar or for broken streaks', async () => {
    const dirty = actionLine('worktree', 'hold', '/wt/stuck', 'dirty');
    // One run short of the bar.
    let dir = await runsDir('runs-stranded-few', null, repeatedRuns(REPO_REAP_STRANDED_MIN_RUNS - 1, [dirty], { held: 1 }));
    expect((await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).filter((i) => i.id.includes('-stranded-'))).toHaveLength(0);
    // The signature streak broke two runs ago — only 2 consecutive newest runs carry it.
    const broken = [
      ...Array.from({ length: REPO_REAP_STRANDED_MIN_RUNS - 2 }, () => runBlock({ held: 1 }, [dirty])),
      runBlock({ held: 1 }, [actionLine('worktree', 'hold', '/wt/stuck', 'active')]),
      runBlock({ held: 1 }, [actionLine('worktree', 'hold', '/wt/other', 'dirty')]),
    ].join('\n') + '\n';
    dir = await runsDir('runs-stranded-broken', null, broken);
    expect((await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).filter((i) => i.id.includes('-stranded-'))).toHaveLength(0);
    // Reaped/would-reap rows never count — only hold/refused streaks.
    dir = await runsDir('runs-stranded-reaped', null, repeatedRuns(REPO_REAP_STRANDED_MIN_RUNS, [actionLine('worktree', 'would-reap', '/wt/gone', 'merged')], { would: 1 }));
    expect((await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW }))).toEqual([]);
  });

  it('emits the roots cell for configured roots failing validation', async () => {
    const report = reportBody({
      rejected_roots: [
        { root: '/Users/x', reason: 'too-broad' },
        { root: '/clones/gone', reason: 'missing-or-symlink' },
      ],
    });
    const dir = await runsDir('runs-roots', report, null);
    const items = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const roots = items.filter((i) => i.id.includes('-roots-'));
    expect(roots).toHaveLength(1);
    expect(validBacklogItem(roots[0])).not.toBeNull();
    expect(roots[0]!.prompt).toContain('too-broad');
    expect(roots[0]!.prompt).toContain('/clones/gone');
    expect(roots[0]!.prompt).toContain('valid_root');
    expect(items).toHaveLength(1);
  });

  it('emits the corrupt cell for unparseable, wrongly-shaped and degraded reports', async () => {
    let dir = await runsDir('runs-badjson', '{"schema": "repo-reap.v1", "counts": [unclosed', null);
    let items = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.filter((i) => i.id.includes('-corrupt-'))).toHaveLength(1);
    expect(items[0]!.prompt).toContain('not valid JSON');
    expect(validBacklogItem(items[0])).not.toBeNull();
    // Schema drift is corruption too.
    dir = await runsDir('runs-schema', reportBody({ schema: 'repo-reap.v2' }), null);
    items = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.filter((i) => i.id.includes('-corrupt-'))).toHaveLength(1);
    expect(items[0]!.prompt).toContain('unexpected schema');
    // A directory at the report path degrades the bounded read.
    dir = await runsDir('runs-degraded', 'directory', null);
    items = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.filter((i) => i.id.includes('-corrupt-'))).toHaveLength(1);
    expect(items[0]!.prompt).toContain('could not be read');
  });

  it('treats missing files as absence, not corruption or stall', async () => {
    const dir = await runsDir('runs-missing', null, null);
    expect(await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).toEqual([]);
    const empty = join(home, 'runs-empty');
    await mkdir(empty, { recursive: true });
    expect(await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);
  });

  it('emits nothing for non-fleet repositories or healthy quiet evidence', async () => {
    const report = reportBody();
    const log = repeatedRuns(3, [actionLine('worktree', 'would-reap', '/wt/a', 'merged'), actionLine('worktree', 'hold', '/wt/b', 'active')], { would: 1, held: 1 });
    const dir = await runsDir('runs-quiet', report, log);
    expect(await repoReapBacklogItems({ repo: 'ashlrai/other-repo', runsDir: dir, now: NOW })).toEqual([]);
    expect(await repoReapBacklogItems({ repo: 'not-a-repo', runsDir: dir, now: NOW })).toEqual([]);
    // Healthy dry-run: would-reap candidates, routine holds, clean report — designed state, no work.
    expect(await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).toEqual([]);
  });

  it('derives stable dedup ids across refreshes and respects the item limit', async () => {
    const report = reportBody({
      rejected_roots: [{ root: '/x', reason: 'too-broad' }],
      actions: [
        { kind: 'clone', path: '/clones/a', action: 'hold', reason: 'no-canonical' },
        { kind: 'clone', path: '/clones/b', action: 'hold', reason: 'has-worktrees' },
        { kind: 'clone', path: '/clones/c', action: 'hold', reason: 'local-only-tags' },
      ],
    });
    const log = repeatedRuns(REPO_REAP_STRANDED_MIN_RUNS, [actionLine('worktree', 'hold', '/wt/stuck', 'dirty')], { held: 1 });
    const dir = await runsDir('runs-stable', report, log);
    const first = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const second = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(first.length).toBeGreaterThanOrEqual(3); // coverage + stranded + roots
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    for (const item of first) expect(validBacklogItem(item)).not.toBeNull();
    const limited = await repoReapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW, limit: 1 });
    expect(limited).toHaveLength(1);
  });
});
