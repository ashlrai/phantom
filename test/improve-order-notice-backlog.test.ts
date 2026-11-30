import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldOrderNoticeCells,
  ORDER_NOTICE_MAX_ITEMS,
  ORDER_NOTICE_MIN_DAYS,
  ORDER_NOTICE_RECURRING,
  orderNoticeBacklogItems,
  parseOrderNoticeSkips,
  type OrderNoticeSkip,
} from '../src/core/improve/order-notice-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const skip = (channel: string, atMs: number, reason: string | null = 'channel has no sender'): OrderNoticeSkip =>
  ({ channel, atMs, reason });

describe('parseOrderNoticeSkips', () => {
  const NOW = Date.parse('2026-11-23T12:00:00.000Z');
  const CUTOFF = NOW - 168 * HOUR;

  it('keeps only contract-valid skipped rows inside the window', () => {
    const rows = [
      J({ key: 'entry-a:job-1', status: 'skipped', channel: 'slack', at: '2026-11-23T10:00:00.000Z', reason: 'channel has no sender' }),
      J({ key: 'entry-b:job-2', status: 'sent', channel: 'telegram', at: '2026-11-23T10:00:00.000Z' }), // healthy path
      J({ key: 'entry-c:job-3', status: 'skipped', channel: 'Bad Channel!', at: '2026-11-23T10:00:00.000Z', reason: 'x' }), // off-grammar channel
      J({ status: 'skipped', channel: 'slack', at: '2026-11-23T10:00:00.000Z' }), // no key
      J({ key: 'k'.repeat(300), status: 'skipped', channel: 'slack', at: '2026-11-23T10:00:00.000Z' }), // oversized key
      J({ key: 'entry-d:job-4', status: 'skipped', channel: 'slack', at: '2026-11-10T10:00:00.000Z' }), // outside window
      J({ key: 'entry-e:job-5', status: 'skipped', channel: 'slack', at: '2026-11-24T10:00:00.000Z' }), // future
      J({ key: 'entry-f:job-6', status: 'skipped', channel: 'slack' }), // no timestamp
      'not json at all',
      '',
    ].join('\n');
    const parsed = parseOrderNoticeSkips(rows, CUTOFF, NOW);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ channel: 'slack', reason: 'channel has no sender' });
    expect(parsed[0]!.atMs).toBe(Date.parse('2026-11-23T10:00:00.000Z'));
  });

  it('tolerates a skipped row with no recorded reason and flattens recorded ones', () => {
    const rows = [
      J({ key: 'a:1', status: 'skipped', channel: 'imessage', at: '2026-11-23T10:00:00.000Z' }),
      J({ key: 'b:2', status: 'skipped', channel: 'imessage', at: '2026-11-22T10:00:00.000Z', reason: `line\nbreak ${'r'.repeat(200)}` }),
    ].join('\n');
    const parsed = parseOrderNoticeSkips(rows, CUTOFF, NOW);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.reason).toBeNull();
    expect(parsed[1]!.reason).not.toContain('\n');
    expect(parsed[1]!.reason!.length).toBeLessThanOrEqual(120);
  });
});

describe('foldOrderNoticeCells', () => {
  const T0 = Date.parse('2026-11-23T08:00:00.000Z');
  const DAY = 24 * HOUR;

  it('groups skips by channel and applies both recurring bars', () => {
    // slack: 3 skips across 2 days → emits. telegram: 5 skips same day → quiet.
    // imessage: 2 skips across 2 days → under the row bar → quiet.
    const skips = [
      skip('slack', T0), skip('slack', T0 + MIN, 'channel has no sender'),
      skip('slack', T0 - DAY),
      ...[0, 1, 2, 3, 4].map((i) => skip('telegram', T0 + i * MIN)),
      skip('imessage', T0), skip('imessage', T0 - DAY),
    ];
    const cells = foldOrderNoticeCells(skips);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ channel: 'slack', count: 3, days: ORDER_NOTICE_MIN_DAYS });
    expect(cells[0]!.firstSeen).toBe(new Date(T0 - DAY).toISOString());
    expect(cells[0]!.lastSeen).toBe(new Date(T0 + MIN).toISOString());
    expect(cells[0]!.lowerBound).toBe(false);
  });

  it('tallies recorded reasons, most frequent first', () => {
    const skips = [
      skip('slack', T0, 'channel has no sender'),
      skip('slack', T0 + MIN, 'channel has no sender'),
      skip('slack', T0 - DAY, 'channel retired'),
      skip('slack', T0 - DAY + MIN, null),
    ];
    const cells = foldOrderNoticeCells(skips);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.reasons).toEqual([
      { text: 'channel has no sender', count: 2 },
      { text: 'channel retired', count: 1 },
    ]);
  });

  it('marks lowerBound when the tail was truncated', () => {
    const cells = foldOrderNoticeCells(
      [skip('slack', T0), skip('slack', T0 + MIN), skip('slack', T0 - DAY)],
      true,
    );
    expect(cells[0]!.lowerBound).toBe(true);
  });
});

describe('orderNoticeBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  // Fixed clock keeps the UTC-day bars deterministic regardless of when the suite runs.
  const NOW = new Date('2026-11-23T12:00:00.000Z');
  /** An ISO timestamp on a fixed UTC day inside the 7-day window. */
  const isoOn = (day: string, hour: number): string => `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`;

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'order-notice-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir holding queue/order-notices.jsonl when rows are given. */
  async function runsDir(name: string, rows?: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'queue'), { recursive: true });
    if (rows !== undefined) await writeFile(join(dir, 'queue', 'order-notices.jsonl'), rows.join('\n') + '\n');
    return dir;
  }
  const skipRow = (key: string, channel: string, at: string, status = 'skipped', reason?: string): string =>
    J({ key, status, channel, at, ...(reason !== undefined ? { reason } : {}) });

  it('emits a per-channel item for recurring skips and validates it', async () => {
    const dir = await runsDir('runs-slack', [
      skipRow('ext-entry-1:job-a', 'slack', isoOn('2026-11-23', 10), 'skipped', 'channel has no sender'),
      skipRow('ext-entry-2:job-b', 'slack', isoOn('2026-11-23', 11), 'skipped', 'channel has no sender'),
      skipRow('ext-entry-3:job-c', 'slack', isoOn('2026-11-22', 9), 'skipped', 'channel has no sender'),
      skipRow('ok-1:job-d', 'telegram', isoOn('2026-11-23', 10), 'sent'),
      skipRow('ok-2:job-e', 'telegram', isoOn('2026-11-22', 9), 'sent'),
      skipRow('ok-3:job-f', 'telegram', isoOn('2026-11-21', 8), 'sent'),
    ]);
    const items = await orderNoticeBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'order-notices' });
    expect(item!.id).toMatch(/^fleet-order-notice-[0-9a-f]{16}$/);
    expect(item!.title).toContain("'slack'");
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain("'slack'");
    expect(item!.prompt).toContain('skipped');
    expect(item!.prompt).toContain('channel has no sender');
    expect(item!.prompt).toContain('order-notices.jsonl');
    expect(item!.prompt).toContain('no-change');
    // Notice keys embed external entry ids — they never reach a prompt.
    expect(item!.prompt).not.toContain('ext-entry-1');
    expect(item!.prompt).not.toContain('job-a');
    expect(item!.prompt).not.toContain('ok-1');
    expect(item!.prompt).not.toContain('job-d');
  });

  it('emits nothing for a same-day burst, thin cells, or sent-only ledgers', async () => {
    // Five skips on one UTC day: over the row bar, under the day bar.
    const burst = await runsDir('runs-burst', [8, 9, 10, 11, 12].map((h, i) =>
      skipRow(`e${i}:j${i}`, 'slack', isoOn('2026-11-23', h))));
    expect(await orderNoticeBacklogItems({ repo: 'ashlrai/phantom', runsDir: burst, now: NOW })).toEqual([]);

    // Two skips across two days: under the row bar.
    const thin = await runsDir('runs-thin', [
      skipRow('e1:j1', 'slack', isoOn('2026-11-23', 10)),
      skipRow('e2:j2', 'slack', isoOn('2026-11-22', 10)),
    ]);
    expect(await orderNoticeBacklogItems({ repo: 'ashlrai/phantom', runsDir: thin, now: NOW })).toEqual([]);
    expect(ORDER_NOTICE_RECURRING).toBe(3);
    expect(ORDER_NOTICE_MIN_DAYS).toBe(2);

    // Sent rows only: the healthy path never emits.
    const sent = await runsDir('runs-sent', [0, 1, 2, 3].map((i) =>
      skipRow(`e${i}:j${i}`, 'telegram', isoOn(i % 2 === 0 ? '2026-11-23' : '2026-11-22', 8 + i), 'sent')));
    expect(await orderNoticeBacklogItems({ repo: 'ashlrai/phantom', runsDir: sent, now: NOW })).toEqual([]);
  });

  it('keeps channels in separate cells and honours the limit', async () => {
    const rows: string[] = [];
    for (const channel of ['slack', 'imessage']) {
      for (const day of ['2026-11-23', '2026-11-22']) {
        for (const hour of [8, 9]) rows.push(skipRow(`${channel}-${day}-${hour}:j`, channel, isoOn(day, hour)));
      }
    }
    const dir = await runsDir('runs-two', rows);
    const items = await orderNoticeBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.title)).toEqual([
      "Order notices keep skipping channel 'imessage'",
      "Order notices keep skipping channel 'slack'",
    ]);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
    expect(await orderNoticeBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW, limit: 1 })).toHaveLength(1);
    expect(ORDER_NOTICE_MAX_ITEMS).toBe(8);
  });

  it('emits nothing for a missing ledger, another repository, or empty evidence', async () => {
    const empty = await runsDir('runs-empty');
    expect(await orderNoticeBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);
    expect(await orderNoticeBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such'), now: NOW })).toEqual([]);

    const dir = await runsDir('runs-repo', [
      skipRow('e1:j1', 'slack', isoOn('2026-11-23', 10)),
      skipRow('e2:j2', 'slack', isoOn('2026-11-23', 11)),
      skipRow('e3:j3', 'slack', isoOn('2026-11-22', 10)),
    ]);
    expect(await orderNoticeBacklogItems({ repo: 'ashlrai/other', runsDir: dir, now: NOW })).toEqual([]);
    expect(await orderNoticeBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir, now: NOW })).toHaveLength(1);
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const dir = await runsDir('runs-trunc');
    const pad = 'x'.repeat(600 * 1024);
    await writeFile(join(dir, 'queue', 'order-notices.jsonl'),
      pad + '\n' + [
        skipRow('e1:j1', 'slack', isoOn('2026-11-23', 10)),
        skipRow('e2:j2', 'slack', isoOn('2026-11-23', 11)),
        skipRow('e3:j3', 'slack', isoOn('2026-11-22', 10)),
      ].join('\n') + '\n');
    const items = await orderNoticeBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const dir = await runsDir('runs-stable', [
      skipRow('e1:j1', 'slack', isoOn('2026-11-23', 10)),
      skipRow('e2:j2', 'slack', isoOn('2026-11-23', 11)),
      skipRow('e3:j3', 'slack', isoOn('2026-11-22', 10)),
    ]);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await orderNoticeBacklogItems(opts);
    const second = await orderNoticeBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeLessThanOrEqual(ORDER_NOTICE_MAX_ITEMS);
  });

  it('appends order-notice items through discovery and dedupes on refresh', async () => {
    // discoverBacklog reads the real clock: rows must sit inside the
    // window at real now. 24h-apart stamps always land on distinct UTC
    // days, so the recurring bars hold at any wall-clock time.
    const at = (hoursAgo: number): string => new Date(Date.now() - hoursAgo * HOUR).toISOString();
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'queue'), { recursive: true });
    await writeFile(join(runs, 'queue', 'order-notices.jsonl'),
      [
        skipRow('e1:j1', 'slack', at(2)),
        skipRow('e2:j2', 'slack', at(26)),
        skipRow('e3:j3', 'slack', at(50)),
      ].join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const noticeItems = first.items.filter((i) => i.id.startsWith('fleet-order-notice-'));
    expect(noticeItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(noticeItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-order-notice-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-order-notice-'))).toHaveLength(1);
  });
});
