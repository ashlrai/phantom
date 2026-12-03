import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldWorktreeRetireEvents,
  worktreeRetireBacklogItems,
  worktreeRetireCells,
  WORKTREE_RETIRE_MIN_DAYS,
  WORKTREE_RETIRE_MIN_EVENTS,
  WORKTREE_RETIRE_WINDOW_HOURS,
} from '../src/core/improve/worktree-retire-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One adverse retirement row in its writer's shape; `line` is the kind plus body. */
const ev = (kindBody: string, msAgo: number): string => `${stamp(msAgo)} ${kindBody}`;

/**
 * n rows for one signature spread across `days` distinct UTC days ending
 * today, so each day's block stays inside its own UTC day.
 */
function series(kindBodyFor: (i: number) => string, days: number, perDay: number): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      rows.push(ev(kindBodyFor(d * perDay + i), d * DAY + i * 300_000));
    }
  }
  return rows;
}

describe('foldWorktreeRetireEvents', () => {
  it('keeps valid rows around an invalid calendar date', () => {
    const a = ev('WT_KEPT_REMOVE_REFUSED RQ-A', 3_600_000);
    const b = ev('WT_KEPT_GIT_UNSAFE RQ-B wt_not_real_dir', 7_200_000);
    const expected = foldWorktreeRetireEvents([a, b].join('\n'), NOW_MS, WORKTREE_RETIRE_WINDOW_HOURS);
    const bad = '2026-13-01 12:00:00 WT_KEPT_REMOVE_REFUSED RQ-X';
    const actual = foldWorktreeRetireEvents([a, bad, b].join('\n'), NOW_MS, WORKTREE_RETIRE_WINDOW_HOURS);
    expect(actual).toEqual({ ...expected, malformedLines: expected.malformedLines + 1 });
  });

  it('folds each adverse retirement family into its signature', () => {
    const rows = [
      ev('WT_KEPT_GIT_UNSAFE RQ-A wt_not_real_dir', 3_600_000),
      ev('WT_KEPT_REMOVE_REFUSED RQ-B', 7_200_000),
      ev('WT_QUARANTINED RQ-C -> quarantine/RQ-C (admin entry left, see 10c NOTES)', 5_000_000),
      ev('REAP_NO_PUBLISH_REFUSED RQ-D', 4_000_000),
      ev('PUBLISH_KEPT_GIT_UNSAFE RQ-E helper_unavailable', 6_000_000),
      ev('PUBLISH_KEPT_GIT_ERROR RQ-F', 8_000_000),
      ev('PUBLISH_ABORT_SECRET_SHAPE RQ-G worktree kept for supervisor', 9_000_000),
      ev('PUBLISH_NOT_DONE RQ-H [RESULT ABORT no-merge-base] worktree kept for supervisor', 10_000_000),
      ev('PUBLISH_NOT_DONE RQ-I [RESULT HOLD upstream-outcome-unknown] worktree kept for supervisor', 11_000_000),
      ev('PUBLISH_NOT_DONE RQ-J [] worktree kept for supervisor', 12_000_000),
      ev('ARCHIVE_NOT_IDLE RQ-K 12h worktree kept', 13_000_000),
      ev('ARCHIVE_NOT_VERIFIED RQ-L worktree kept', 14_000_000),
      ev('ARCHIVE_SCRUB_HIT RQ-M', 15_000_000),
      ev('ARCHIVE_SKIP RQ-N bad_base', 16_000_000),
      ev('ARCHIVE_REAP_SKIP RQ-O reaping_claimed', 17_000_000),
      ev('ARCHIVE_REAP_MAX_EXCEEDED 375>200', 18_000_000),
      ev('ARCHIVE_IDLE_H_CLAMPED using=2', 19_000_000),
      ev('ARCHIVE_IDLE_H_REJECTED using=12 RQ-P', 20_000_000),
      ev('REAP_SKIP ownership-unknown RQ-Q', 21_000_000),
      ev('REAP_SKIP git remove failed RQ-R', 22_000_000),
    ].join('\n');
    const fold = foldWorktreeRetireEvents(rows, NOW_MS, WORKTREE_RETIRE_WINDOW_HOURS);
    expect(fold.malformedLines).toBe(0);
    const sigs = [...fold.cells.keys()].sort();
    expect(sigs).toEqual([
      'archive-held:not-idle',
      'archive-held:not-verified',
      'archive-skip:bad_base',
      'archive-skip:max-exceeded',
      'archive-skip:reaping_claimed',
      'env:idle-h-clamped',
      'env:idle-h-rejected',
      'git-unsafe:no-publish-refused',
      'git-unsafe:publish-error',
      'git-unsafe:publish-kept:helper_unavailable',
      'git-unsafe:remove-refused',
      'git-unsafe:worktree-kept:wt_not_real_dir',
      'publish-not-done:abort:no-merge-base',
      'publish-not-done:hold:upstream-outcome-unknown',
      'publish-not-done:no-result',
      'quarantine:worktree',
      'reap-skip:git-remove-failed',
      'reap-skip:ownership-unknown',
      'secret-shape:archive-scrub',
      'secret-shape:publish',
    ]);
    for (const cell of fold.cells.values()) {
      expect(cell.count).toBe(1);
      expect(cell.days.size).toBe(1);
    }
  });

  it('routes secret-shape and git-unsafe publish aborts out of publish-not-done', () => {
    const rows = [
      // publish.sh's early scrub gates emit RESULT ABORT secret-shape[-notes]
      // without PUBLISH-ABORT, so they land inside PUBLISH_NOT_DONE's bracket.
      ev('PUBLISH_NOT_DONE RQ-A [RESULT ABORT secret-shape] worktree kept for supervisor', 3_600_000),
      ev('PUBLISH_NOT_DONE RQ-B [RESULT ABORT secret-shape-notes] worktree kept for supervisor', 7_200_000),
      ev('PUBLISH_NOT_DONE RQ-C [RESULT ABORT git-unsafe wt_not_real_dir] worktree kept for supervisor', 5_000_000),
      ev('PUBLISH_NOT_DONE RQ-D [RESULT ABORT git-safe-unavailable] worktree kept for supervisor', 4_000_000),
      ev('PUBLISH_NOT_DONE RQ-E [RESULT DENIED Denied paths: 2] worktree kept for supervisor', 6_000_000),
      ev('PUBLISH_NOT_DONE RQ-F [RESULT MERGED original157] worktree kept for supervisor', 8_000_000),
      ev('PUBLISH_NOT_DONE RQ-G [garbage-no-result-head] worktree kept for supervisor', 9_000_000),
    ].join('\n');
    const fold = foldWorktreeRetireEvents(rows, NOW_MS, WORKTREE_RETIRE_WINDOW_HOURS);
    expect([...fold.cells.keys()].sort()).toEqual([
      'git-unsafe:publish-abort',
      'publish-not-done:denied',
      'publish-not-done:merged',
      'publish-not-done:unparsed',
      'secret-shape:publish-result',
    ]);
    expect(fold.cells.get('secret-shape:publish-result')!.count).toBe(2);
    expect(fold.cells.get('git-unsafe:publish-abort')!.count).toBe(2);
  });

  it('collapses git_config_unsafe keys and unknown gs reasons safely', () => {
    const rows = [
      ev('WT_KEPT_GIT_UNSAFE RQ-A git_config_unsafe:core.hooksPath', 3_600_000),
      ev('WT_KEPT_GIT_UNSAFE RQ-B git_config_unsafe:http.sslVerify', 7_200_000),
      ev('PUBLISH_KEPT_GIT_UNSAFE RQ-C some_future_reason', 5_000_000),
      ev('PUBLISH_KEPT_GIT_UNSAFE RQ-D submodule_nested_git', 4_000_000),
    ].join('\n');
    const fold = foldWorktreeRetireEvents(rows, NOW_MS, WORKTREE_RETIRE_WINDOW_HOURS);
    expect([...fold.cells.keys()].sort()).toEqual([
      'git-unsafe:publish-kept:submodule_nested_git',
      'git-unsafe:publish-kept:unrecognized',
      'git-unsafe:worktree-kept:git-config-unsafe',
    ]);
    expect(fold.cells.get('git-unsafe:worktree-kept:git-config-unsafe')!.count).toBe(2);
  });

  it('skips designed keeps, successes and unrelated kinds as context', () => {
    const rows = [
      // wt_closed_prune's designed retention decisions — never evidence.
      ev('REAP_SKIP dirty RQ-A', 3_600_000),
      ev('REAP_SKIP live-process RQ-B', 3_700_000),
      ev('REAP_SKIP not-closed RQ-C', 3_800_000),
      ev('REAP_SKIP keep-list RQ-D', 3_900_000),
      ev('REAP_SKIP claimed RQ-E', 4_000_000),
      ev('REAP_SKIP unsafe-path RQ-F', 4_100_000),
      ev('REAP_SKIP not-a-linked-worktree RQ-G', 4_200_000),
      ev('REAP_SKIP protected-payload RQ-H', 4_300_000),
      // Success and exclusion rows.
      ev('WT_REMOVED RQ-I', 4_400_000),
      ev('ARCHIVED RQ-J sha=abc size=10', 4_500_000),
      ev('ARCHIVED_DONE RQ-K', 4_600_000),
      ev('ARCHIVE_EXCLUDED RQ-L src/secret.pem', 4_700_000),
      ev('QUARANTINE_EXCLUDED RQ-M .env', 4_800_000),
      ev('QUARANTINE_EXCLUDED_TRACKED RQ-N foo.txt', 4_900_000),
      ev('PUBLISHED RQ-O https://github.com/ashlrai/phantom/pull/1', 5_000_000),
      ev('EMPTY_DONE RQ-P', 5_100_000),
      ev('EMPTY RQ-Q', 5_200_000),
      ev('PUBLISH_START RQ-R pool-a', 5_300_000),
      // Unrelated event kinds on the same journal.
      ev('READY_LOCK_TIMEOUT dispatchd-read waited 10.2s', 5_400_000),
      ev('REMAP RQ-S from=devin to=work reason=free_capacity', 5_500_000),
      ev('SLOTS devin 2->3 reason=raise headroom', 5_600_000),
      ev('REAP TIMEOUT RQ-T lane=devin age=7000 limit=7200', 5_700_000),
      ev('MODEL_CAPACITY_SEEN devin ok', 5_800_000),
    ].join('\n');
    const fold = foldWorktreeRetireEvents(rows, NOW_MS, WORKTREE_RETIRE_WINDOW_HOURS);
    expect(fold.cells.size).toBe(0);
    expect(fold.malformedLines).toBe(0);
  });

  it('marks retirement kinds with broken bodies malformed and counts window edges', () => {
    const rows = [
      ev('WT_KEPT_GIT_UNSAFE', 3_600_000), // no body at all
      ev('WT_KEPT_GIT_UNSAFE bad!job wt_not_real_dir', 3_700_000), // job fails JID
      ev('PUBLISH_NOT_DONE RQ-A worktree kept for supervisor', 3_800_000), // no bracket
      ev('PUBLISH_NOT_DONE bad!job [] worktree kept for supervisor', 3_900_000),
      ev('ARCHIVE_SKIP RQ-A', 4_000_000), // missing reason
      ev('ARCHIVE_REAP_MAX_EXCEEDED lots>200', 4_100_000), // non-numeric count
      ev('ARCHIVE_IDLE_H_CLAMPED using=abc', 4_200_000),
      ev('REAP_SKIP onlyoneword', 4_300_000), // no job token
      ev('WT_QUARANTINED', 4_400_000),
      ev('ARCHIVE_NOT_IDLE RQ-A soon worktree kept', 4_500_000), // hours not <n>h
      // Out-of-window and future rows never count.
      ev('WT_KEPT_REMOVE_REFUSED RQ-Z', WORKTREE_RETIRE_WINDOW_HOURS * 3_600_000 + 3_600_000),
      ev('WT_KEPT_REMOVE_REFUSED RQ-Y', -3_600_000),
      // Timestamped but fails the event shape.
      `${stamp(3_600_000)} lowercase-kind body`,
      'not an event line',
    ].join('\n');
    const fold = foldWorktreeRetireEvents(rows, NOW_MS, WORKTREE_RETIRE_WINDOW_HOURS);
    expect(fold.cells.size).toBe(0);
    expect(fold.malformedLines).toBeGreaterThanOrEqual(10);
  });

  it('keeps unrecognized REAP_SKIP whys visible as their own cells', () => {
    const rows = [
      ev('REAP_SKIP some-new-hold RQ-A', 3_600_000),
      ev('REAP_SKIP some-new-hold RQ-B', 3_700_000),
      ev('REAP_SKIP another-new-why RQ-C', 3_800_000),
    ].join('\n');
    const fold = foldWorktreeRetireEvents(rows, NOW_MS, WORKTREE_RETIRE_WINDOW_HOURS);
    expect([...fold.cells.keys()].sort()).toEqual([
      'reap-skip:unrecognized:another-new-why',
      'reap-skip:unrecognized:some-new-hold',
    ]);
  });
});

describe('worktreeRetireCells', () => {
  it('emits signatures at the recurring bars: enough rows across enough distinct UTC days', () => {
    const rows = series(() => 'WT_KEPT_REMOVE_REFUSED RQ-A', WORKTREE_RETIRE_MIN_DAYS, Math.ceil(WORKTREE_RETIRE_MIN_EVENTS / WORKTREE_RETIRE_MIN_DAYS) + 1);
    const cells = worktreeRetireCells(foldWorktreeRetireEvents(rows.join('\n'), NOW_MS, WORKTREE_RETIRE_WINDOW_HOURS));
    expect(cells).toHaveLength(1);
    expect(cells[0]!.signature).toBe('git-unsafe:remove-refused');
    expect(cells[0]!.count).toBeGreaterThanOrEqual(WORKTREE_RETIRE_MIN_EVENTS);
    expect(cells[0]!.days.size).toBeGreaterThanOrEqual(WORKTREE_RETIRE_MIN_DAYS);
  });

  it('does not emit below the count or day bars', () => {
    // Under the count bar.
    const few = series(() => 'WT_KEPT_REMOVE_REFUSED RQ-A', 2, 1);
    expect(worktreeRetireCells(foldWorktreeRetireEvents(few.join('\n'), NOW_MS, WORKTREE_RETIRE_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough rows, one UTC day only.
    const oneDay = series(() => 'WT_KEPT_REMOVE_REFUSED RQ-A', 1, WORKTREE_RETIRE_MIN_EVENTS + 2);
    expect(worktreeRetireCells(foldWorktreeRetireEvents(oneDay.join('\n'), NOW_MS, WORKTREE_RETIRE_WINDOW_HOURS))).toEqual([]);
  });

  it('orders cells by count descending, then signature', () => {
    const rows = [
      ...series((i) => `WT_KEPT_GIT_UNSAFE RQ-${String(i).padStart(2, '0')} wt_not_real_dir`, 2, 3),
      ...series(() => 'WT_KEPT_REMOVE_REFUSED RQ-Z', 2, 2),
      ...series(() => 'ARCHIVE_SCRUB_HIT RQ-Y', 2, 4),
    ];
    const cells = worktreeRetireCells(foldWorktreeRetireEvents(rows.join('\n'), NOW_MS, WORKTREE_RETIRE_WINDOW_HOURS));
    expect(cells.map((c) => c.signature)).toEqual([
      'secret-shape:archive-scrub',
      'git-unsafe:worktree-kept:wt_not_real_dir',
      'git-unsafe:remove-refused',
    ]);
  });
});

describe('worktreeRetireBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'worktree-retire-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose root dispatch-events.log carries the given lines. */
  async function runsDir(name: string, rows: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'dispatch-events.log'), rows.join('\n') + '\n');
    return dir;
  }

  it('emits an item for a retirement signature whose rows recur across days', async () => {
    const rows = series(() => 'WT_KEPT_GIT_UNSAFE RQ-A wt_not_real_dir', WORKTREE_RETIRE_MIN_DAYS, 2);
    const dir = await runsDir('runs-retire', rows);
    const items = await worktreeRetireBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'worktree-retire' });
    expect(item!.id).toMatch(/^fleet-worktree-retire-[0-9a-f]{16}$/);
    expect(item!.title).toContain('git-safety');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('WT_KEPT_GIT_UNSAFE');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('wt_not_real_dir');
    expect(item!.prompt).toContain('reap-one.sh');
    expect(item!.prompt).toContain('git-safe-env.sh');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits nothing for missing evidence, another repository, or below-bar rows', async () => {
    expect(await worktreeRetireBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await worktreeRetireBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // Designed keeps alone never count.
    const designed = [
      ev('REAP_SKIP dirty RQ-A', 3_600_000),
      ev('REAP_SKIP live-process RQ-B', 7_200_000),
      ev('WT_REMOVED RQ-C', 5_000_000),
      ev('PUBLISHED RQ-D https://github.com/ashlrai/phantom/pull/9', 4_000_000),
    ];
    const dirDesigned = await runsDir('runs-designed', designed);
    expect(await worktreeRetireBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirDesigned, now: NOW })).toEqual([]);

    // Adverse rows below the recurring bars.
    const quiet = [ev('WT_KEPT_REMOVE_REFUSED RQ-A', 3_600_000), ev('ARCHIVE_SCRUB_HIT RQ-B', 7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await worktreeRetireBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    const oneDay = series(() => 'WT_KEPT_REMOVE_REFUSED RQ-A', 1, WORKTREE_RETIRE_MIN_EVENTS + 2);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await worktreeRetireBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    expect(await worktreeRetireBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await worktreeRetireBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('emits distinct items per signature and states truncation as a lower bound', async () => {
    const rows = [
      ...series(() => 'WT_KEPT_REMOVE_REFUSED RQ-A', WORKTREE_RETIRE_MIN_DAYS, 2),
      ...series(() => 'ARCHIVE_SCRUB_HIT RQ-B', WORKTREE_RETIRE_MIN_DAYS, 2),
      ...series(() => 'REAP_SKIP ownership-unknown RQ-C', WORKTREE_RETIRE_MIN_DAYS, 2),
    ];
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(9 * 1024 * 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await worktreeRetireBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...series(() => 'WT_KEPT_REMOVE_REFUSED RQ-A', 2, 2),
      ...series(() => 'ARCHIVE_SCRUB_HIT RQ-B', 2, 3),
      ...series(() => 'REAP_SKIP ownership-unknown RQ-C', 2, 2),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await worktreeRetireBacklogItems(opts);
    const second = await worktreeRetireBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(3);
    const limited = await worktreeRetireBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends worktree-retire items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(
        join(runs, 'dispatch-events.log'),
        series(() => 'WT_KEPT_REMOVE_REFUSED RQ-A', WORKTREE_RETIRE_MIN_DAYS, 2).join('\n') + '\n',
      );
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const retireItems = first.items.filter((i) => i.id.startsWith('fleet-worktree-retire-'));
      expect(retireItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(retireItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-worktree-retire-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-worktree-retire-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
