import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EMPTY_READY_MAX_ITEMS,
  EMPTY_READY_MIN_DAYS,
  EMPTY_READY_MIN_EVENTS,
  emptyReadyBacklogItems,
  foldEmptyReadyCells,
  parseEmptyReadyEvents,
  type EmptyReadyEvent,
} from '../src/core/improve/empty-ready-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const ev = (lane: string, atMs: number, live = 0): EmptyReadyEvent => ({ lane, atMs, live });
/** The writer's own stamp shape: local 'YYYY-MM-DD HH:MM:SS', no offset. */
const writerTs = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

describe('parseEmptyReadyEvents', () => {
  const NOW = Date.parse('2026-11-28T12:00:00.000Z');
  const CUTOFF = NOW - 168 * HOUR;

  it('keeps only contract-valid EMPTY_READY event rows inside the window', () => {
    const rows = [
      J({ ts: writerTs(NOW - HOUR), name: 'EMPTY_READY codex-local', file: 'bin/dispatchd.py', old: 3, new_rule: 'ramp blocked', reason: 'empty-ready rule', status: 'event', live: 0 }),
      J({ ts: writerTs(NOW - 2 * HOUR), name: 'EMPTY_READY devin-flash', status: 'event', live: 4 }),
      // The one-time capacity audit rows: never evidence.
      J({ ts: writerTs(NOW - HOUR), name: 'GATE_LOAD_MAX', status: 'proposed', new_rule: 'delete' }),
      J({ ts: writerTs(NOW - HOUR), name: 'slots devin ceiling/target', status: 'changed', old: 6 }),
      J({ ts: writerTs(NOW - HOUR), name: 'claude-api target', status: 'kept-true-limit' }),
      // Dedupe-first machinery rows.
      J({ ts: writerTs(NOW - HOUR), name: 'DEDUPE-LIVE-CLAIM', status: 'changed' }),
      // Off-contract shapes.
      J({ ts: writerTs(NOW - HOUR), name: 'EMPTY_READY', status: 'event', live: 0 }), // no lane
      J({ ts: writerTs(NOW - HOUR), name: 'EMPTY_READY bad lane!', status: 'event', live: 0 }), // space in lane
      J({ ts: writerTs(NOW - HOUR), name: 'EMPTY_READY claude', status: 'event' }), // no live
      J({ ts: writerTs(NOW - HOUR), name: 'EMPTY_READY claude', status: 'event', live: -1 }), // negative live
      J({ ts: writerTs(NOW - HOUR), name: 'EMPTY_READY claude', status: 'event', live: 1.5 }), // fractional live
      J({ ts: writerTs(NOW - HOUR), name: 'EMPTY_READY claude', status: 'sent', live: 0 }), // wrong status
      J({ name: 'EMPTY_READY claude', status: 'event', live: 0 }), // no timestamp
      J({ ts: writerTs(NOW + DAY), name: 'EMPTY_READY claude', status: 'event', live: 0 }), // future
      J({ ts: writerTs(NOW - 200 * HOUR), name: 'EMPTY_READY claude', status: 'event', live: 0 }), // outside window
      'not json at all',
      '',
    ].join('\n');
    const parsed = parseEmptyReadyEvents(rows, CUTOFF, NOW);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ lane: 'codex-local', live: 0 });
    expect(parsed[1]).toMatchObject({ lane: 'devin-flash', live: 4 });
  });

  it('accepts ISO stamps too — parseLedgerTs reads both writer and ledger dialects', () => {
    const rows = [
      J({ ts: '2026-11-28T10:00:00.000Z', name: 'EMPTY_READY zai', status: 'event', live: 2 }),
      J({ ts: '2026-11-27T10:00:00.000Z', name: 'EMPTY_READY zai', status: 'event', live: 0 }),
    ].join('\n');
    const parsed = parseEmptyReadyEvents(rows, CUTOFF, NOW);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.atMs).toBe(Date.parse('2026-11-28T10:00:00.000Z'));
  });
});

describe('foldEmptyReadyCells', () => {
  const T0 = Date.parse('2026-11-23T08:00:00.000Z');

  it('groups transitions by lane and applies both recurring bars', () => {
    // codex-local: 12 transitions across 4 days → emits.
    // devin-flash: 20 transitions on one day → under the day bar → quiet.
    // zai: 5 transitions across 5 days → under the count bar → quiet.
    const events = [
      ...[0, 1, 2, 3].flatMap((d) => [0, 1, 2].map((h) =>
        ev('codex-local', T0 - d * DAY + h * HOUR, d === 0 ? 0 : (d === 3 && h === 2 ? 0 : 2)))),
      ...[0, 1, 2, 3, 4].map((i) => ev('zai', T0 - i * DAY)),
      ...Array.from({ length: 20 }, (_, i) => ev('devin-flash', T0 + i * 30 * 60_000, 1)),
    ];
    const cells = foldEmptyReadyCells(events);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      lane: 'codex-local', count: 12, days: EMPTY_READY_MIN_DAYS,
      idleCount: 4, busyCount: 8,
    });
    expect(cells[0]!.firstSeen).toBe(new Date(T0 - 3 * DAY).toISOString());
    expect(cells[0]!.lastSeen).toBe(new Date(T0 + 2 * HOUR).toISOString());
    expect(cells[0]!.lowerBound).toBe(false);
    expect(EMPTY_READY_MIN_EVENTS).toBe(12);
    expect(EMPTY_READY_MIN_DAYS).toBe(4);
  });

  it('marks lowerBound when the tail was truncated', () => {
    const events = Array.from({ length: EMPTY_READY_MIN_EVENTS }, (_, i) =>
      ev('claude', T0 - (i % EMPTY_READY_MIN_DAYS) * DAY + i * HOUR, 0));
    const cells = foldEmptyReadyCells(events, true);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.lowerBound).toBe(true);
  });
});

describe('emptyReadyBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  // Fixed clock keeps the UTC-day bars deterministic regardless of when the suite runs.
  const NOW = new Date('2026-11-28T12:00:00.000Z');
  /** An ISO timestamp on a fixed UTC day inside the 7-day window. */
  const isoOn = (day: string, hour: number): string => `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`;
  /** EMPTY_READY_MIN_EVENTS rows spread over EMPTY_READY_MIN_DAYS distinct UTC days, all before NOW's noon stamp. */
  const starvingRows = (lane: string, live: number | ((i: number) => number) = 0): string[] => {
    const rows: string[] = [];
    for (let i = 0; i < EMPTY_READY_MIN_EVENTS; i += 1) {
      const day = `2026-11-${String(28 - (i % EMPTY_READY_MIN_DAYS)).padStart(2, '0')}`;
      const lv = typeof live === 'function' ? live(i) : live;
      rows.push(J({ ts: isoOn(day, 8 + (i % 4)), name: `EMPTY_READY ${lane}`, file: 'bin/dispatchd.py',
        old: 3, new_rule: 'ramp blocked: no runnable ready lines (no work, not a health limit)',
        reason: 'empty-ready rule', status: 'event', live: lv }));
    }
    return rows;
  };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'empty-ready-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir holding export/caps-sweep.jsonl when rows are given. */
  async function runsDir(name: string, rows?: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'export'), { recursive: true });
    if (rows !== undefined) await writeFile(join(dir, 'export', 'caps-sweep.jsonl'), rows.join('\n') + '\n');
    return dir;
  }

  it('emits a per-lane item for recurring starvation and validates it', async () => {
    const dir = await runsDir('runs-starve', [
      ...starvingRows('codex-local', (i) => (i < 4 ? 0 : 2)),
      ...starvingRows('devin-flash', 1),
      // Audit and dedupe rows never emit even when numerous.
      ...Array.from({ length: 30 }, () => J({ ts: isoOn('2026-11-09', 2), name: 'GATE_LOAD_MAX', status: 'proposed' })),
      ...Array.from({ length: 30 }, () => J({ ts: isoOn('2026-11-10', 3), name: 'DEDUPE-LIVE-CLAIM', status: 'changed' })),
    ]);
    const items = await emptyReadyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(2);
    const [first, second] = items;
    // Sorted by count desc: devin-flash (12 busy) vs codex-local (12 mixed) — equal counts sort by lane name.
    expect(first).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'empty-ready' });
    expect(first!.id).toMatch(/^fleet-empty-ready-[0-9a-f]{16}$/);
    expect(first!.title).toContain("'codex-local'");
    expect(validBacklogItem(first)).not.toBeNull();
    expect(first!.prompt).toContain("'codex-local'");
    expect(first!.prompt).toContain('EMPTY_READY');
    expect(first!.prompt).toContain('caps-sweep.jsonl');
    expect(first!.prompt).toContain('4 while the lane ran nothing and 8 while it was already running work');
    expect(first!.prompt).toContain('no-change');
    expect(second!.title).toContain("'devin-flash'");
    expect(second!.prompt).toContain('all 12 while the lane was already running work');
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
  });

  it('emits nothing for a same-day burst, thin cells, or audit-only journals', async () => {
    // 30 transitions on one UTC day: over the count bar, under the day bar.
    const burst = await runsDir('runs-burst',
      Array.from({ length: 30 }, () => J({ ts: isoOn('2026-11-28', 8), name: 'EMPTY_READY claude', status: 'event', live: 0 })));
    expect(await emptyReadyBacklogItems({ repo: 'ashlrai/phantom', runsDir: burst, now: NOW })).toEqual([]);

    // Fewer than the count bar across many days.
    const thin = await runsDir('runs-thin',
      Array.from({ length: EMPTY_READY_MIN_EVENTS - 1 }, (_, i) =>
        J({ ts: isoOn(`2026-11-${String(28 - (i % 6)).padStart(2, '0')}`, 8), name: 'EMPTY_READY claude', status: 'event', live: 0 })));
    expect(await emptyReadyBacklogItems({ repo: 'ashlrai/phantom', runsDir: thin, now: NOW })).toEqual([]);

    // Audit rows only: the one-time sweep never recurs.
    const audit = await runsDir('runs-audit',
      Array.from({ length: 40 }, () => J({ ts: isoOn('2026-11-09', 2), name: 'GATE_LOAD_MAX', status: 'proposed' })));
    expect(await emptyReadyBacklogItems({ repo: 'ashlrai/phantom', runsDir: audit, now: NOW })).toEqual([]);
  });

  it('emits nothing for a missing journal, another repository, or empty evidence', async () => {
    const empty = await runsDir('runs-empty');
    expect(await emptyReadyBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);
    expect(await emptyReadyBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such'), now: NOW })).toEqual([]);

    const dir = await runsDir('runs-repo', starvingRows('claude'));
    expect(await emptyReadyBacklogItems({ repo: 'ashlrai/other', runsDir: dir, now: NOW })).toEqual([]);
    expect(await emptyReadyBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir, now: NOW })).toHaveLength(1);
  });

  it('honours the journalPath override and the item limit', async () => {
    const journal = join(home, 'custom-caps.jsonl');
    await writeFile(journal, [...starvingRows('claude'), ...starvingRows('grok')].join('\n') + '\n');
    const items = await emptyReadyBacklogItems({ repo: 'ashlrai/phantom', journalPath: journal, now: NOW });
    expect(items).toHaveLength(2);
    expect(await emptyReadyBacklogItems({ repo: 'ashlrai/phantom', journalPath: journal, now: NOW, limit: 1 })).toHaveLength(1);
    expect(EMPTY_READY_MAX_ITEMS).toBe(8);
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const dir = await runsDir('runs-trunc');
    const pad = 'x'.repeat(4 * 1024 * 1024 + 1024);
    await writeFile(join(dir, 'export', 'caps-sweep.jsonl'),
      pad + '\n' + starvingRows('claude').join('\n') + '\n');
    const items = await emptyReadyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const dir = await runsDir('runs-stable', starvingRows('codex-local'));
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await emptyReadyBacklogItems(opts);
    const second = await emptyReadyBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeLessThanOrEqual(EMPTY_READY_MAX_ITEMS);
  });

  it('appends empty-ready items through discovery and dedupes on refresh', async () => {
    // discoverBacklog reads the real clock: rows must sit inside the
    // window at real now. 24h-apart stamps always land on distinct UTC
    // days, so the recurring bars hold at any wall-clock time.
    const iso = (ms: number): string => new Date(ms).toISOString();
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'export'), { recursive: true });
    const rows = Array.from({ length: EMPTY_READY_MIN_EVENTS }, (_, i) =>
      J({ ts: iso(Date.now() - (i % 5) * DAY - HOUR), name: 'EMPTY_READY codex-local', status: 'event', live: i < 3 ? 0 : 1 }));
    await writeFile(join(runs, 'export', 'caps-sweep.jsonl'), rows.join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const readyItems = first.items.filter((i) => i.id.startsWith('fleet-empty-ready-'));
    expect(readyItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(readyItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-empty-ready-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-empty-ready-'))).toHaveLength(1);
  });
});
