import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  batchLifecycleBacklogItems,
  batchLifecycleCells,
  foldBatchLifecycleEvents,
  BATCH_KEPT_MIN_DAYS,
  BATCH_KEPT_MIN_EVENTS,
  BATCH_LIFECYCLE_WINDOW_HOURS,
  BATCH_MEMBER_MIN_COUNT,
  BATCH_MEMBER_MIN_DAYS,
  BATCH_RELEASE_MIN_DAYS,
  BATCH_RELEASE_MIN_EVENTS,
} from '../src/core/improve/batch-lifecycle-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One BATCH claim line in the writer's shape (dispatchd.py batch formation). */
function formedLine(bid: string, members: number, msAgo: number): string {
  return `${stamp(msAgo)} BATCH ${bid} ${members} tasks repo=ashlrai/phantom area=src/core lane=claude size_target=8`;
}

/** One BATCH_RELEASED line in the writer's shape (release_batch's caller vocabulary). */
function releasedLine(bid: string, members: number, reason: string, msAgo: number): string {
  return `${stamp(msAgo)} BATCH_RELEASED ${bid} ${members} tasks requeued (${reason})`;
}

/** One BATCH_REAPED line in the writer's shape (reap_batch's outcome tallies + tune move). */
function reapedLine(bid: string, lane: string, tally: { done?: number; skipped?: number; failed?: number; deferred?: number; unreported?: number; requeued?: number }, msAgo: number, tune = 'hold completion 0.60'): string {
  const d = tally.done ?? 0;
  const s = tally.skipped ?? 0;
  const f = tally.failed ?? 0;
  const df = tally.deferred ?? 0;
  const u = tally.unreported ?? 0;
  const r = tally.requeued ?? f + df + u;
  return `${stamp(msAgo)} BATCH_REAPED ${bid} done=${d} skipped=${s} failed=${f} deferred=${df} unreported=${u} requeued=${r} size[${lane}] 8->8 (${tune})`;
}

/** One BUNDLE_MEMBER_KEPT line in the writer's shape (retire_member_worktree kept-* class). */
function memberKeptLine(bid: string, job: string, why: string, msAgo: number): string {
  return `${stamp(msAgo)} BUNDLE_MEMBER_KEPT ${bid} ${job} ${why}`;
}

/** One bundle-worktree KEPT line in the writer's shape (retire_bundle_worktree refusal). */
function bundleKeptLine(bid: string, detail: string, msAgo: number): string {
  return `${stamp(msAgo)} KEPT ${bid} bundle worktree ${detail}`;
}

let bidSeq = 0;
const bid = (): string => `RQ-BATCH-ASHLRAI-PHANTOM-CORE-${(bidSeq++).toString(16).padStart(8, '0')}`;

describe('foldBatchLifecycleEvents', () => {
  it('keeps valid rows around an invalid calendar date', () => {
    const a = releasedLine(bid(), 3, 'launch held', 3_600_000);
    const b = releasedLine(bid(), 3, 'launch held', 7_200_000);
    const expected = foldBatchLifecycleEvents([a, b].join('\n'), NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS);
    const bad = `2026-13-01 12:00:00 BATCH_RELEASED ${bid()} 3 tasks requeued (launch held)`;
    const actual = foldBatchLifecycleEvents([a, bad, b].join('\n'), NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS);
    expect(actual).toEqual({ ...expected, malformedLines: expected.malformedLines + 1 });
  });

  it('keeps only in-window batch-lifecycle rows whose bodies validate', () => {
    const b = bid();
    const rows = [
      formedLine(b, 4, 3_600_000),
      releasedLine(b, 4, 'launch held', 7_200_000),
      reapedLine(bid(), 'claude', { done: 3, unreported: 2 }, 5_000_000),
      memberKeptLine(bid(), 'RQ-K-1', 'kept (remove failed)', 4_000_000),
      bundleKeptLine(bid(), 'has changes outside BRIDGE_NOTES.md', 4_500_000),
      releasedLine(bid(), 3, 'launch held', BATCH_LIFECYCLE_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      releasedLine(bid(), 3, 'launch held', -3_600_000), // future timestamp
      `${stamp(3_600_000)} SLOTS devin 2->3 reason=raise headroom`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} KEPT RQ-SOLO-1 worktree remove failed`, // non-bundle KEPT: another fold's evidence
      `${stamp(3_600_000)} BATCH_RELEASED NOT-A-BATCH 3 tasks requeued (launch held)`, // off-contract bid
      `${stamp(3_600_000)} BATCH_RELEASED ${bid()} 3 tasks requeued ()`, // empty reason
      `${stamp(3_600_000)} BATCH_REAPED ${bid()} done=x skipped=0 failed=0 deferred=0 unreported=0 requeued=0 size[claude] 8->8 (hold)`, // non-numeric tally
      `${stamp(3_600_000)} BUNDLE_MEMBER_KEPT ${bid()} RQ-K-2 untouched`, // writer only emits kept-* classes
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`,
      '',
    ].join('\n');
    const fold = foldBatchLifecycleEvents(rows, NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS);
    expect(fold.formed).toBe(1);
    expect(fold.formedMembers).toBe(4);
    expect(fold.releases.size).toBe(1);
    expect(fold.releases.get('launch held')).toMatchObject({ releases: 1, members: 4 });
    expect(fold.lanes.get('claude')).toMatchObject({ reaped: 1, unreported: 2, unreportedBundles: 1, completed: 3 });
    expect(fold.kept.events).toBe(2);
    expect(fold.kept.memberKept).toBe(1);
    expect(fold.kept.bundleKept).toBe(1);
    expect(fold.kept.reasons.get('remove failed')).toBe(1);
    expect(fold.kept.reasons.get('changes-outside-notes')).toBe(1);
    expect(fold.malformedLines).toBeGreaterThanOrEqual(5);
  });

  it('tallies reap outcomes per lane and keeps the newest tune verdict', () => {
    const rows = [
      reapedLine(bid(), 'devin', { done: 2, skipped: 1, failed: 1, deferred: 1, unreported: 1, requeued: 3 }, 3_600_000, 'completion 0.50'),
      reapedLine(bid(), 'devin', { done: 4, unreported: 3 }, 7_200_000, 'hold completion 0.75'),
      reapedLine(bid(), 'claude', { deferred: 2 }, 5_000_000),
    ].join('\n');
    const fold = foldBatchLifecycleEvents(rows, NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS);
    const devin = fold.lanes.get('devin')!;
    expect(devin).toMatchObject({ reaped: 2, unreported: 4, unreportedBundles: 2, deferred: 1, deferredBundles: 1, failed: 1, completed: 7 });
    expect(devin.lastTune).toBe('hold completion 0.75');
    expect(fold.lanes.get('claude')).toMatchObject({ reaped: 1, deferred: 2, deferredBundles: 1 });
  });

  it('normalizes release reasons case and whitespace into one cell', () => {
    const rows = [
      releasedLine(bid(), 2, 'launch held', DAY),
      releasedLine(bid(), 3, '  Launch   Held ', 2 * DAY),
      releasedLine(bid(), 4, 'LAUNCH HELD', 3 * DAY),
    ].join('\n');
    const fold = foldBatchLifecycleEvents(rows, NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS);
    expect(fold.releases.size).toBe(1);
    const cell = fold.releases.get('launch held')!;
    expect(cell.releases).toBe(3);
    expect(cell.members).toBe(9);
    expect(cell.days.size).toBe(3);
  });
});

describe('batchLifecycleCells', () => {
  it('emits a release cell only at the count-plus-days bars', () => {
    const under = [
      releasedLine(bid(), 3, 'spawn failed', DAY),
      releasedLine(bid(), 3, 'spawn failed', 2 * DAY),
    ].join('\n');
    expect(batchLifecycleCells(foldBatchLifecycleEvents(under, NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS))).toEqual([]);

    const oneDay = Array.from({ length: BATCH_RELEASE_MIN_EVENTS + 1 }, (_, i) =>
      releasedLine(bid(), 3, 'route lock busy', i * 3_600_000)).join('\n');
    expect(batchLifecycleCells(foldBatchLifecycleEvents(oneDay, NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS))).toEqual([]);

    const rows = [
      releasedLine(bid(), 3, 'route lock busy', DAY),
      releasedLine(bid(), 3, 'route lock busy', 2 * DAY),
      releasedLine(bid(), 3, 'route lock busy', 3 * DAY),
    ].join('\n');
    const cells = batchLifecycleCells(foldBatchLifecycleEvents(rows, NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS));
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'release' });
    if (cells[0]!.kind === 'release') {
      expect(cells[0]!.cell.reason).toBe('route lock busy');
      expect(cells[0]!.cell.releases).toBeGreaterThanOrEqual(BATCH_RELEASE_MIN_EVENTS);
      expect(cells[0]!.cell.days.size).toBeGreaterThanOrEqual(BATCH_RELEASE_MIN_DAYS);
    }
  });

  it('emits unreported and deferred lane cells only at the member-plus-days bars', () => {
    // Six unreported members across two days on devin.
    const unreportedRows = [
      ...Array.from({ length: 3 }, (_, i) => reapedLine(bid(), 'devin', { done: 5, unreported: 2 }, DAY + i * 3_600_000)),
      ...Array.from({ length: 3 }, (_, i) => reapedLine(bid(), 'devin', { done: 5, unreported: 2 }, 2 * DAY + i * 3_600_000)),
    ].join('\n');
    const cells = batchLifecycleCells(foldBatchLifecycleEvents(unreportedRows, NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS));
    const un = cells.filter((c) => c.kind === 'unreported');
    expect(un).toHaveLength(1);
    if (un[0]!.kind === 'unreported') {
      expect(un[0]!.cell.lane).toBe('devin');
      expect(un[0]!.cell.unreported).toBe(12);
      expect(un[0]!.cell.unreported).toBeGreaterThanOrEqual(BATCH_MEMBER_MIN_COUNT);
      expect(un[0]!.cell.days.size).toBeGreaterThanOrEqual(BATCH_MEMBER_MIN_DAYS);
    }

    // Same tally on one day only: below the days bar.
    const oneDay = Array.from({ length: 3 }, (_, i) => reapedLine(bid(), 'devin', { unreported: 3 }, i * 3_600_000)).join('\n');
    expect(batchLifecycleCells(foldBatchLifecycleEvents(oneDay, NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS))).toEqual([]);

    // Deferred members get their own cell kind — one lane, one cell.
    const deferredRows = [
      ...Array.from({ length: 2 }, (_, i) => reapedLine(bid(), 'claude', { done: 6, deferred: 3 }, DAY + i * DAY)),
      ...Array.from({ length: 2 }, (_, i) => reapedLine(bid(), 'claude', { done: 6, deferred: 3 }, 4 * DAY + i * DAY)),
    ].join('\n');
    const deferredCells = batchLifecycleCells(foldBatchLifecycleEvents(deferredRows, NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS));
    expect(deferredCells.map((c) => c.kind)).toEqual(['deferred']);
    if (deferredCells[0]!.kind === 'deferred') {
      expect(deferredCells[0]!.cell.lane).toBe('claude');
      expect(deferredCells[0]!.cell.deferred).toBe(12);
    }
  });

  it('emits the kept cell at the events-plus-days bars and ignores other KEPT lines', () => {
    const rows = [
      memberKeptLine(bid(), 'RQ-K-1', 'kept (remove failed)', DAY),
      bundleKeptLine(bid(), 'remove failed', 2 * DAY),
      memberKeptLine(bid(), 'RQ-K-2', 'kept (move failed)', 3 * DAY),
      `${stamp(4 * DAY)} KEPT RQ-SOLO-9 worktree remove failed`, // not a bundle receipt
    ].join('\n');
    const fold = foldBatchLifecycleEvents(rows, NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS);
    expect(fold.kept.events).toBe(3);
    expect(fold.kept.memberKept).toBe(2);
    expect(fold.kept.bundleKept).toBe(1);
    const cells = batchLifecycleCells(fold);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.kind).toBe('kept');
    if (cells[0]!.kind === 'kept') {
      expect(cells[0]!.cell.events).toBeGreaterThanOrEqual(BATCH_KEPT_MIN_EVENTS);
      expect(cells[0]!.cell.days.size).toBeGreaterThanOrEqual(BATCH_KEPT_MIN_DAYS);
    }
  });

  it('orders cells by recorded volume descending with a stable key tiebreak', () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => releasedLine(bid(), 3, 'launch held', (i + 1) * DAY)),
      ...Array.from({ length: 2 }, (_, i) => reapedLine(bid(), 'devin', { unreported: 4 }, (i + 1) * DAY)),
      ...Array.from({ length: 2 }, (_, i) => reapedLine(bid(), 'claude', { deferred: 4 }, (i + 1) * DAY)),
    ].join('\n');
    const cells = batchLifecycleCells(foldBatchLifecycleEvents(rows, NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS));
    // unreported 8 and deferred 8 tie on volume; 'deferred:claude' sorts before 'unreported:devin'.
    expect(cells.map((c) => c.kind)).toEqual(['deferred', 'unreported', 'release']);
    const again = batchLifecycleCells(foldBatchLifecycleEvents(rows, NOW_MS, BATCH_LIFECYCLE_WINDOW_HOURS));
    expect(again.map((c) => (c.kind === 'release' ? c.cell.reason : c.kind === 'kept' ? 'kept' : `${c.kind}:${c.cell.lane}`)))
      .toEqual(cells.map((c) => (c.kind === 'release' ? c.cell.reason : c.kind === 'kept' ? 'kept' : `${c.kind}:${c.cell.lane}`)));
  });
});

describe('batchLifecycleBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'batch-lifecycle-backlog-'));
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

  it('emits an item for a release reason that recurs across days', async () => {
    const rows = [
      releasedLine(bid(), 3, 'launch held', DAY),
      releasedLine(bid(), 3, 'launch held', 2 * DAY),
      releasedLine(bid(), 4, 'launch held', 3 * DAY),
    ];
    const dir = await runsDir('runs-released', rows);
    const items = await batchLifecycleBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'dispatch-batch-lifecycle' });
    expect(item!.id).toMatch(/^fleet-batch-lifecycle-release-[0-9a-f]{16}$/);
    expect(item!.title).toContain('launch held');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('launch held');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('BATCH_RELEASED');
    expect(item!.prompt).toContain('release_batch');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits lane items for recurring unreported and deferred tallies', async () => {
    const rows = [
      ...Array.from({ length: 2 }, (_, i) => reapedLine(bid(), 'devin', { done: 6, unreported: 3 }, DAY + i * DAY)),
      ...Array.from({ length: 2 }, (_, i) => reapedLine(bid(), 'devin', { done: 6, deferred: 3 }, 3 * DAY + i * DAY)),
      ...Array.from({ length: 2 }, (_, i) => reapedLine(bid(), 'devin', { done: 6, unreported: 3 }, 5 * DAY + i * DAY)),
    ].join('\n');
    const dir = await runsDir('runs-tallies', rows.split('\n'));
    const items = await batchLifecycleBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const ids = items.map((i) => i.id);
    expect(ids.some((id) => id.startsWith('fleet-batch-lifecycle-unreported-'))).toBe(true);
    expect(ids.some((id) => id.startsWith('fleet-batch-lifecycle-deferred-'))).toBe(true);
    const un = items.find((i) => i.id.startsWith('fleet-batch-lifecycle-unreported-'))!;
    expect(un.prompt).toContain("lane 'devin'");
    expect(un.prompt).toContain('unreported');
    expect(un.prompt).toContain('BRIDGE_NOTES.md');
    const df = items.find((i) => i.id.startsWith('fleet-batch-lifecycle-deferred-'))!;
    expect(df.prompt).toContain('member_prepared');
    expect(df.prompt).toContain('Member worktree was not prepared');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits the kept item for recurring worktree-retire refusals', async () => {
    const rows = [
      memberKeptLine(bid(), 'RQ-K-1', 'kept (remove failed)', DAY),
      memberKeptLine(bid(), 'RQ-K-2', 'kept (status failed)', 2 * DAY),
      bundleKeptLine(bid(), 'has changes outside BRIDGE_NOTES.md', 3 * DAY),
    ];
    const dir = await runsDir('runs-kept', rows);
    const items = await batchLifecycleBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^fleet-batch-lifecycle-kept-[0-9a-f]{16}$/);
    expect(items[0]!.prompt).toContain('BUNDLE_MEMBER_KEPT');
    expect(items[0]!.prompt).toContain('bundle-failed');
    expect(items[0]!.prompt).toContain('remove failed');
    expect(items[0]!.prompt).toContain('changes-outside-notes');
  });

  it('emits nothing for missing evidence, another repository, or below-bar activity', async () => {
    expect(await batchLifecycleBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await batchLifecycleBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of releases on one day is ordinary churn, not a pattern.
    const quiet = [releasedLine(bid(), 3, 'launch held', DAY), releasedLine(bid(), 3, 'launch held', DAY + 3_600_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await batchLifecycleBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Below the member-count bar: two unreported members is one bad checklist.
    const few = [reapedLine(bid(), 'devin', { unreported: 2 }, DAY), reapedLine(bid(), 'devin', { unreported: 2 }, 2 * DAY)];
    const dirFew = await runsDir('runs-few', few);
    expect(await batchLifecycleBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirFew, now: NOW })).toEqual([]);

    expect(await batchLifecycleBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await batchLifecycleBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = [
      releasedLine(bid(), 3, 'launch held', DAY),
      releasedLine(bid(), 3, 'launch held', 2 * DAY),
      releasedLine(bid(), 3, 'launch held', 3 * DAY),
    ];
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(9 * 1024 * 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await batchLifecycleBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => releasedLine(bid(), 3, 'launch held', (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => releasedLine(bid(), 3, 'spawn failed', (i + 1) * DAY)),
      memberKeptLine(bid(), 'RQ-K-1', 'kept (remove failed)', DAY),
      memberKeptLine(bid(), 'RQ-K-2', 'kept (status failed)', 2 * DAY),
      memberKeptLine(bid(), 'RQ-K-3', 'kept (move failed)', 3 * DAY),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await batchLifecycleBacklogItems(opts);
    const second = await batchLifecycleBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeGreaterThanOrEqual(3);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await batchLifecycleBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends batch-lifecycle items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), [
        releasedLine(bid(), 3, 'launch held', DAY),
        releasedLine(bid(), 3, 'launch held', 2 * DAY),
        releasedLine(bid(), 3, 'launch held', 3 * DAY),
      ].join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const batchItems = first.items.filter((i) => i.id.startsWith('fleet-batch-lifecycle-'));
      expect(batchItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(batchItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-batch-lifecycle-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-batch-lifecycle-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
