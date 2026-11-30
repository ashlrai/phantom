/**
 * leaderThreadBacklogItems — the Leader thread's dead-letter cells as
 * self-improvement backlog items. The feed folds
 * readLeaderThreadUndelivered's set ('failed', or 'pending' past the
 * 72 h offer window) into per-(kind, channel) pending cells and one
 * failed-transport cell at the three-message / two-UTC-day bars, emits
 * a source-health item when the delivery index is unreadable, and stays
 * silent on a missing store. Hermetic: the read seam is injected for
 * unit cases; one suite writes the real thread store under a temp HOME.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  foldLeaderThreadCells,
  LEADER_THREAD_MAX_ITEMS,
  LEADER_THREAD_MIN_DAYS,
  LEADER_THREAD_MIN_ITEMS,
  leaderThreadBacklogItems,
} from '../src/core/improve/leader-thread-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';
import type {
  LeaderThreadUndeliveredItem,
  LeaderThreadUndeliveredRead,
} from '../src/core/vision/leader-thread.js';

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

const undelivered = (
  id: string,
  over: Partial<LeaderThreadUndeliveredItem> = {},
): LeaderThreadUndeliveredItem => ({
  id,
  at: iso(4 * DAY),
  channel: 'system',
  kind: 'question',
  text: `fake ${id}`,
  telegram: 'pending',
  attempts: 0,
  ...over,
});

const canned = (status: LeaderThreadUndeliveredRead['status'], items: LeaderThreadUndeliveredItem[] = []): LeaderThreadUndeliveredRead =>
  ({ status, items });
const seam = (read: LeaderThreadUndeliveredRead) => () => read;

describe('foldLeaderThreadCells', () => {
  it('groups pending by (kind, channel) and folds failed into one transport cell', () => {
    const cells = foldLeaderThreadCells([
      undelivered('lt-20261101000000-aaaaaa', { kind: 'question', channel: 'system' }),
      undelivered('lt-20261101010000-bbbbbb', { kind: 'question', channel: 'system', at: iso(5 * DAY) }),
      undelivered('lt-20261101020000-cccccc', { kind: 'memo', channel: 'system', at: iso(6 * DAY) }),
      undelivered('lt-20261101030000-dddddd', { kind: 'question', channel: 'telegram', at: iso(7 * DAY) }),
      undelivered('lt-20261101040000-eeeeee', { kind: 'memo', channel: 'system', telegram: 'failed', attempts: 3, at: iso(8 * DAY) }),
      undelivered('lt-20261101050000-ffffff', { kind: 'update', channel: 'verse', telegram: 'failed', attempts: 3, at: iso(9 * DAY) }),
    ]);
    expect(cells.map((c) => [c.state, c.kind, c.channel, c.items])).toEqual([
      ['failed', '', '', 2],
      ['pending', 'question', 'system', 2],
      ['pending', 'memo', 'system', 1],
      ['pending', 'question', 'telegram', 1],
    ]);
    const failed = cells[0]!;
    expect(failed.kinds).toEqual([{ text: 'memo', count: 1 }, { text: 'update', count: 1 }]);
    expect(failed.channels).toEqual([{ text: 'system', count: 1 }, { text: 'verse', count: 1 }]);
    expect(failed.attempts).toEqual([{ text: '3', count: 2 }]);
    const pending = cells[1]!;
    expect(pending.days.length).toBe(2);
    expect(pending.neverAttempted).toBe(2);
    expect(pending.ids).toEqual(['lt-20261101000000-aaaaaa', 'lt-20261101010000-bbbbbb']);
  });

  it('counts unparseable post times as items but never as days or seen bounds', () => {
    const cells = foldLeaderThreadCells([
      undelivered('lt-20261101000000-aaaaaa', { at: 'not-a-time' }),
      undelivered('lt-20261101010000-bbbbbb', { at: 'also-bad' }),
      undelivered('lt-20261101020000-cccccc', { at: 'still-bad' }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ items: 3, days: [], firstSeen: null, lastSeen: null, lastMs: null });
    expect(cells[0]!.ids).toHaveLength(3);
  });

  it('quotes only thread-shaped ids, newest post first, capped at three', () => {
    const cells = foldLeaderThreadCells([
      undelivered('not-an-id', { at: iso(9 * DAY) }),
      undelivered('lt-20261101000000-aaaaaa', { at: iso(8 * DAY) }),
      undelivered('lt-20261102000000-bbbbbb', { at: iso(7 * DAY) }),
      undelivered('lt-20261103000000-cccccc', { at: iso(6 * DAY) }),
      undelivered('lt-20261104000000-dddddd', { at: iso(5 * DAY) }),
    ]);
    expect(cells[0]!.ids).toEqual([
      'lt-20261104000000-dddddd',
      'lt-20261103000000-cccccc',
      'lt-20261102000000-bbbbbb',
    ]);
  });

  it('splits never-attempted from attempted and tallies recorded attempt counts', () => {
    const cells = foldLeaderThreadCells([
      undelivered('lt-20261101000000-aaaaaa', { attempts: 0 }),
      undelivered('lt-20261101010000-bbbbbb', { attempts: 1 }),
      undelivered('lt-20261101020000-cccccc', { attempts: 1 }),
      undelivered('lt-20261101030000-dddddd', { attempts: 2 }),
    ]);
    expect(cells[0]).toMatchObject({ items: 4, neverAttempted: 1 });
    expect(cells[0]!.attempts).toEqual([{ text: '1', count: 2 }, { text: '2', count: 1 }]);
  });
});

describe('leaderThreadBacklogItems', () => {
  it('emits only for the fleet repository', async () => {
    const read = canned('ok', [
      undelivered('lt-20261101000000-aaaaaa'),
      undelivered('lt-20261102000000-bbbbbb', { at: iso(5 * DAY) }),
      undelivered('lt-20261103000000-cccccc', { at: iso(6 * DAY) }),
    ]);
    expect(await leaderThreadBacklogItems({ repo: 'ashlrai/other', readUndelivered: seam(read), now: new Date(NOW) })).toEqual([]);
    expect(await leaderThreadBacklogItems({ repo: '  ', readUndelivered: seam(read), now: new Date(NOW) })).toEqual([]);
  });

  it('is silent on a missing store and on an empty undelivered set', async () => {
    const opts = { repo: 'ashlrai/phantom', now: new Date(NOW) };
    expect(await leaderThreadBacklogItems({ ...opts, readUndelivered: seam(canned('missing')) })).toEqual([]);
    expect(await leaderThreadBacklogItems({ ...opts, readUndelivered: seam(canned('ok')) })).toEqual([]);
    expect(await leaderThreadBacklogItems({ ...opts, readUndelivered: seam(canned('degraded')) })).toEqual([]);
  });

  it('emits one source-health item when the delivery state is unavailable', async () => {
    const items = await leaderThreadBacklogItems({
      repo: 'ashlrai/phantom',
      readUndelivered: seam(canned('unavailable')),
      now: new Date(NOW),
    });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 2, repo: 'ashlrai/phantom', area: 'leader-thread-delivery' });
    expect(item!.id).toMatch(/^leader-thread-source-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('unavailable');
    expect(item!.prompt).toContain('thread-index.json');
    expect(item!.prompt).toContain('pendingOutbound');
    expect(item!.prompt).toContain('drainLeaderThread');
  });

  it('emits a pending cell at the recurring bars with the full evidence brief', async () => {
    const items = await leaderThreadBacklogItems({
      repo: 'ashlrai/phantom',
      readUndelivered: seam(canned('ok', [
        undelivered('lt-20261101000000-aaaaaa'),
        undelivered('lt-20261102000000-bbbbbb', { at: iso(5 * DAY) }),
        undelivered('lt-20261103000000-cccccc', { at: iso(6 * DAY), attempts: 1 }),
      ])),
      now: new Date(NOW),
    });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'leader-thread-delivery' });
    expect(item!.id).toMatch(/^leader-thread-pending-[0-9a-f]{16}$/);
    expect(item!.title).toContain('question');
    expect(item!.title).toContain('system');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('72-hour drain window');
    expect(item!.prompt).toContain('never recorded a send attempt');
    expect(item!.prompt).toContain('3 distinct UTC day(s)');
    expect(item!.prompt).toContain('lt-20261103000000-cccccc');
    expect(item!.prompt).toContain('thread-index.json');
    expect(item!.prompt).toContain('drainLeaderThread');
    expect(item!.prompt).toContain('gateThreadMessage');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).toContain('owner-only');
    // Message text never enters the prompt.
    expect(item!.prompt).not.toContain('fake lt-');
  });

  it('holds below the item and day bars', async () => {
    const opts = { repo: 'ashlrai/phantom', now: new Date(NOW) };
    // Three messages, one UTC day.
    const oneDay = [0, 1, 2].map((h) => undelivered(`lt-2026110${1 + h}000000-aaaaa${h}`, { at: iso(h * HOUR) }));
    expect(await leaderThreadBacklogItems({ ...opts, readUndelivered: seam(canned('ok', oneDay)) })).toEqual([]);
    // Two messages across two days.
    const twoItems = [
      undelivered('lt-20261101000000-aaaaaa'),
      undelivered('lt-20261102000000-bbbbbb', { at: iso(5 * DAY) }),
    ];
    expect(await leaderThreadBacklogItems({ ...opts, readUndelivered: seam(canned('ok', twoItems)) })).toEqual([]);
    expect(LEADER_THREAD_MIN_ITEMS).toBe(3);
    expect(LEADER_THREAD_MIN_DAYS).toBe(2);
  });

  it('folds failed deliveries into one transport cell quoting the kind mix', async () => {
    const items = await leaderThreadBacklogItems({
      repo: 'ashlrai/phantom',
      readUndelivered: seam(canned('ok', [
        undelivered('lt-20261101000000-aaaaaa', { kind: 'memo', telegram: 'failed', attempts: 3 }),
        undelivered('lt-20261102000000-bbbbbb', { kind: 'question', telegram: 'failed', attempts: 3, at: iso(5 * DAY) }),
        undelivered('lt-20261103000000-cccccc', { kind: 'question', telegram: 'failed', attempts: 3, at: iso(6 * DAY) }),
      ])),
      now: new Date(NOW),
    });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item!.id).toMatch(/^leader-thread-failed-[0-9a-f]{16}$/);
    expect(item!.title).toContain('exhausting Telegram delivery');
    expect(item!.prompt).toContain('Kind mix:');
    expect(item!.prompt).toContain("'question' ×2");
    expect(item!.prompt).toContain("'memo' ×1");
    expect(item!.prompt).toContain('3-attempt cap');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('emits pending and failed cells separately and honours the limit', async () => {
    const pending = [0, 1, 2].map((i) =>
      undelivered(`lt-2026110${1 + i}000000-aaaaa${i}`, { kind: 'memo', channel: 'system', at: iso((4 + i) * DAY) }));
    const failed = [0, 1, 2].map((i) =>
      undelivered(`lt-2026111${1 + i}000000-bbbbb${i}`, { kind: 'update', telegram: 'failed', attempts: 3, at: iso((5 + i) * DAY) }));
    const both = await leaderThreadBacklogItems({
      repo: 'ashlrai/phantom',
      readUndelivered: seam(canned('ok', [...pending, ...failed])),
      now: new Date(NOW),
    });
    expect(both).toHaveLength(2);
    expect(both.map((i) => i.id)).toEqual([
      expect.stringMatching(/^leader-thread-failed-/),
      expect.stringMatching(/^leader-thread-pending-/),
    ]);
    const limited = await leaderThreadBacklogItems({
      repo: 'ashlrai/phantom',
      readUndelivered: seam(canned('ok', [...pending, ...failed])),
      limit: 1,
      now: new Date(NOW),
    });
    expect(limited).toHaveLength(1);
    expect(LEADER_THREAD_MAX_ITEMS).toBe(8);
  });

  it('marks cells a lower bound when the read was degraded', async () => {
    const items = await leaderThreadBacklogItems({
      repo: 'ashlrai/phantom',
      readUndelivered: seam(canned('degraded', [
        undelivered('lt-20261101000000-aaaaaa'),
        undelivered('lt-20261102000000-bbbbbb', { at: iso(5 * DAY) }),
        undelivered('lt-20261103000000-cccccc', { at: iso(6 * DAY) }),
      ])),
      now: new Date(NOW),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('keeps item ids stable across refreshes so dedupe re-asserts rather than duplicates', async () => {
    const read = canned('ok', [
      undelivered('lt-20261101000000-aaaaaa'),
      undelivered('lt-20261102000000-bbbbbb', { at: iso(5 * DAY) }),
      undelivered('lt-20261103000000-cccccc', { at: iso(6 * DAY) }),
    ]);
    const opts = { repo: 'ashlrai/phantom', readUndelivered: seam(read), now: new Date(NOW) };
    const first = await leaderThreadBacklogItems(opts);
    const second = await leaderThreadBacklogItems({ ...opts, now: new Date(NOW + DAY) });
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
  });

  it('never throws: a throwing read seam or fold bug yields no items', async () => {
    expect(await leaderThreadBacklogItems({
      repo: 'ashlrai/phantom',
      readUndelivered: () => { throw new Error('store exploded'); },
      now: new Date(NOW),
    })).toEqual([]);
  });
});

describe('leaderThreadBacklogItems against the real thread store', () => {
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    savedHome = process.env['HOME'];
    home = mkdtempSync(join(tmpdir(), 'leader-thread-backlog-'));
    process.env['HOME'] = home;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  function leaderDir(): string {
    return join(home, '.ashlr', 'vision', 'leader');
  }
  function writeStore(rows: readonly Record<string, unknown>[], delivery: Record<string, { telegram: 'pending' | 'sent' | 'failed'; attempts: number }>): void {
    mkdirSync(leaderDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(leaderDir(), 'thread.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, { mode: 0o600 });
    writeFileSync(join(leaderDir(), 'thread-index.json'), `${JSON.stringify({
      v: 1, updatedAt: new Date(NOW).toISOString(), delivery, memosPosted: [], modelCalls: {},
    })}\n`, { mode: 0o600 });
  }
  const row = (id: string, atMs: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id, at: new Date(atMs).toISOString(), from: 'leader', channel: 'system', kind: 'question', text: `fake ${id}`, ...over,
  });

  it('folds the real read path: dead letters in the store become backlog items', async () => {
    // NOW is fixed; the reader's `now` comes from opts.now, so ages are exact.
    writeStore(
      [
        row('lt-20261101000000-aaaaaa', NOW - 4 * DAY),
        row('lt-20261102000000-bbbbbb', NOW - 5 * DAY),
        row('lt-20261103000000-cccccc', NOW - 6 * DAY),
        row('lt-20261104000000-dddddd', NOW - 7 * DAY, { kind: 'memo' }),
        // A fresh pending message is the drain's own queue — never lists.
        row('lt-20261123000000-eeeeee', NOW - HOUR),
        // A sent message is proved — never lists.
        row('lt-20261122000000-ffffff', NOW - 2 * DAY, { kind: 'update' }),
      ],
      {
        'lt-20261101000000-aaaaaa': { telegram: 'pending', attempts: 0 },
        'lt-20261102000000-bbbbbb': { telegram: 'pending', attempts: 0 },
        'lt-20261103000000-cccccc': { telegram: 'pending', attempts: 0 },
        'lt-20261104000000-dddddd': { telegram: 'pending', attempts: 0 },
        'lt-20261123000000-eeeeee': { telegram: 'pending', attempts: 0 },
        'lt-20261122000000-ffffff': { telegram: 'sent', attempts: 1 },
      },
    );
    const items = await leaderThreadBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW) });
    // 3 question/system pending across 3 days → one cell; the single memo
    // is below the item bar and never emits.
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^leader-thread-pending-[0-9a-f]{16}$/);
    expect(items[0]!.prompt).toContain('3 message(s)');
    expect(validBacklogItem(items[0])).not.toBeNull();
  });

  it('emits the source-health item when the index is malformed', async () => {
    mkdirSync(leaderDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(leaderDir(), 'thread.jsonl'), `${JSON.stringify(row('lt-20261101000000-aaaaaa', NOW - 4 * DAY))}\n`, { mode: 0o600 });
    writeFileSync(join(leaderDir(), 'thread-index.json'), '{"v":2}\n', { mode: 0o600 });
    const items = await leaderThreadBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW) });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^leader-thread-source-[0-9a-f]{16}$/);
    expect(items[0]!.priority).toBe(2);
  });

  it('stays silent when the thread store does not exist', async () => {
    expect(await leaderThreadBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW) })).toEqual([]);
  });
});
