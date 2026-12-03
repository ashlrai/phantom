import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldLeaderTickEvidence,
  leaderTickCells,
  leaderTickBacklogItems,
  parseLeaderTickJournal,
  LEADER_TICK_MIN_DAYS,
  LEADER_TICK_MIN_FAILS,
  LEADER_TICK_WINDOW_MS,
} from '../src/core/improve/leader-tick-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
/** leader-tick.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS ZZZ' shape (zone read as UTC). */
const stamp = (msAgo: number): string => `${new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ')} UTC`;

/** One journal line in the writer's shape: '<stamp> <message>'. */
function line(message: string, msAgo: number): string {
  return `${stamp(msAgo)} ${message}`;
}

const LOCK_BUSY = 'tick lock busy; exit';
const HEARTBEAT = 'tick model=opus (default_opus) world=ok top=RQ-EXAMPLE share=50/ok mode=off/ok pace=hold/ok';
const STOP_KILL = 'KILL or LEADER_TICK_OFF present; exit';
const PLAN_OK = 'plan ok=True model=opus reason=None out_len=1234';
const PLAN_FAIL = 'plan ok=False model=opus reason=broker_down out_len=0';
const READY_BACKUP = 'ready backup tick-20261128T120000.json';
const RESTOCK_MISSING = 'restock.py missing or symlink; skip';
const RESTOCK_OK = 'restock rc=0 dry=False';
const RESTOCK_FAIL = 'restock rc=1 dry=False';

/**
 * n lines of one message spread across `days` distinct UTC days ending
 * today, so each day's block stays inside its own UTC day.
 */
function series(message: string, days: number, perDay: number): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      rows.push(line(message, d * DAY + i * 600_000));
    }
  }
  return rows;
}

describe('parseLeaderTickJournal', () => {
  it('keeps valid rows around an invalid calendar date', () => {
    const a = line(LOCK_BUSY, 3_600_000);
    const b = line(HEARTBEAT, 7_200_000);
    const expected = parseLeaderTickJournal([a, b].join('\n'));
    const bad = '2026-13-01 12:00:00 UTC tick lock busy; exit';
    const actual = parseLeaderTickJournal([a, bad, b].join('\n'));
    expect(actual).toEqual({ ...expected, invalidRows: expected.invalidRows + 1 });
  });

  it('keeps every on-contract message and resolves the stamp as UTC wall time', () => {
    const rows = [
      line(LOCK_BUSY, 3_600_000),
      line(HEARTBEAT, 7_200_000),
      line(STOP_KILL, 5_000_000),
      line('KILL present before plan; exit', 5_100_000),
      line('KILL before plan; skip', 5_200_000),
      line('KILL before restock; skip', 5_300_000),
      line(PLAN_OK, 4_000_000),
      line(PLAN_FAIL, 4_500_000),
      line(READY_BACKUP, 4_600_000),
      line('ready backup None', 4_700_000),
      line(RESTOCK_MISSING, 3_900_000),
      line(RESTOCK_OK, 3_800_000),
      line(RESTOCK_FAIL, 3_700_000),
      '2026-11-28 07:00:00 EST tick lock busy; exit', // zone abbrev accepted, wall time still UTC
      '',
    ].join('\n');
    const { lines, invalidRows } = parseLeaderTickJournal(rows);
    expect(invalidRows).toBe(0);
    expect(lines).toHaveLength(14);
    const est = lines.find((l) => l.detail === LOCK_BUSY && l.atMs === NOW_MS - 5 * 3_600_000)!;
    expect(est.verdict).toBe('lock-busy');
    const planFail = lines.find((l) => l.verdict === 'plan-fail')!;
    expect(planFail.reason).toBe('broker_down');
    const restockFail = lines.find((l) => l.verdict === 'restock-fail')!;
    expect(restockFail.rc).toBe('1');
    expect(lines.find((l) => l.detail === 'ready backup None')!.verdict).toBe('info');
  });

  it('counts timestamped rows that fail the writer contract and ignores foreign text', () => {
    const rows = [
      'not a journal line',
      'partial append without stamp',
      '2026-11-28 03:42:11 UTC', // stamp only, no message
      '2026-11-28 03:42:11 UTC tick lock busy', // near-miss: missing '; exit'
      '2026-11-28 03:42:11 UTC tick lock busy; exit extra', // trailing text
      '2026-11-28 03:42:11 UTC plan ok=yes model=opus reason=None out_len=0', // non-bool ok
      '2026-11-28 03:42:11 UTC plan ok=False model=opus reason=None', // missing out_len
      '2026-11-28 03:42:11 UTC restock rc=1 dry=maybe', // non-bool dry
      '2026-11-28 03:42:11 UTC restock rc=1', // missing dry
      '2026-11-28 03:42:11 UTC ready backup', // missing name
      '2026-02-30 10:00:00 UTC tick lock busy; exit', // impossible calendar day
      '2026-11-28 24:00:00 UTC tick lock busy; exit', // impossible clock hour
      '2026-11-28 03:42:11 tick lock busy; exit', // missing zone token
      '2026-11-28T03:42:11Z tick lock busy; exit', // ISO stamp is not this writer
      '',
    ].join('\n');
    const { lines, invalidRows } = parseLeaderTickJournal(rows);
    expect(lines).toHaveLength(0);
    expect(invalidRows).toBe(12);
  });
});

describe('foldLeaderTickEvidence and leaderTickCells', () => {
  it('folds in-window verdicts into per-verdict stats and tracks context', () => {
    const rows = [
      ...series(LOCK_BUSY, LEADER_TICK_MIN_DAYS, 2),
      line(HEARTBEAT, 3_600_000),
      line(PLAN_OK, 7_200_000),
      line(RESTOCK_OK, 1_800_000),
      line(STOP_KILL, 1_000_000),
    ];
    const { lines } = parseLeaderTickJournal(rows.join('\n'));
    const fold = foldLeaderTickEvidence(lines, { nowMs: NOW_MS });
    expect(fold.records).toBe(rows.length);
    expect(fold.outsideWindow).toBe(0);
    expect(fold.stats.get('lock-busy')!.count).toBe(LEADER_TICK_MIN_DAYS * 2);
    expect(fold.stats.get('heartbeat')!.count).toBe(1);
    expect(fold.stats.get('stop')!.count).toBe(1);
    // Lock-busy meets the bars but a heartbeat exists — contended, not starved.
    expect(leaderTickCells(fold)).toEqual([]);
  });

  it('emits lock-starved only when lock-busy recurs across days with zero heartbeats', () => {
    const { lines } = parseLeaderTickJournal(series(LOCK_BUSY, LEADER_TICK_MIN_DAYS, 2).join('\n'));
    const fold = foldLeaderTickEvidence(lines, { nowMs: NOW_MS });
    const cells = leaderTickCells(fold);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'lock-starved' });
    expect(cells[0]!.stat.count).toBe(LEADER_TICK_MIN_DAYS * 2);
    expect(cells[0]!.stat.days.size).toBe(LEADER_TICK_MIN_DAYS);
  });

  it('emits plan-fail, restock-fail and restock-missing cells on the recurring bars', () => {
    const rows = [
      ...series(PLAN_FAIL, LEADER_TICK_MIN_DAYS, 2),
      ...series(RESTOCK_FAIL, LEADER_TICK_MIN_DAYS, 2),
      ...series(RESTOCK_MISSING, LEADER_TICK_MIN_DAYS, 2),
      line(HEARTBEAT, 3_600_000),
      line(PLAN_OK, 7_200_000),
      line(RESTOCK_OK, 1_800_000),
    ];
    const { lines } = parseLeaderTickJournal(rows.join('\n'));
    const fold = foldLeaderTickEvidence(lines, { nowMs: NOW_MS });
    const kinds = leaderTickCells(fold).map((c) => c.kind);
    expect(kinds).toEqual(['plan-fail', 'restock-fail', 'restock-missing']);
    const planCell = leaderTickCells(fold).find((c) => c.kind === 'plan-fail')!;
    expect([...planCell.stat.reasons]).toEqual(['broker_down']);
    const restockCell = leaderTickCells(fold).find((c) => c.kind === 'restock-fail')!;
    expect([...restockCell.stat.rcCodes]).toEqual(['1']);
  });

  it('keeps below-bar and single-day adverse verdicts out of the cells', () => {
    const rows = [
      ...series(PLAN_FAIL, 1, LEADER_TICK_MIN_FAILS + 2), // one UTC day only
      line(RESTOCK_FAIL, 3_600_000),
      line(RESTOCK_FAIL, 7_200_000), // two fails, below MIN_FAILS
      line(RESTOCK_MISSING, 5_000_000),
    ];
    const { lines } = parseLeaderTickJournal(rows.join('\n'));
    const fold = foldLeaderTickEvidence(lines, { nowMs: NOW_MS });
    expect(fold.stats.get('plan-fail')!.count).toBe(LEADER_TICK_MIN_FAILS + 2);
    expect(leaderTickCells(fold)).toEqual([]);
  });

  it('excludes out-of-window and future-skewed lines and counts them', () => {
    const rows = [
      ...series(RESTOCK_FAIL, LEADER_TICK_MIN_DAYS, 2),
      line(RESTOCK_FAIL, LEADER_TICK_WINDOW_MS + DAY), // outside window
      line(RESTOCK_FAIL, -3_600_000), // beyond the 60s future skew
      line(RESTOCK_FAIL, -30_000), // inside the skew allowance
    ];
    const { lines } = parseLeaderTickJournal(rows.join('\n'));
    const fold = foldLeaderTickEvidence(lines, { nowMs: NOW_MS });
    expect(fold.outsideWindow).toBe(2);
    const stat = fold.stats.get('restock-fail')!;
    expect(stat.count).toBe(LEADER_TICK_MIN_DAYS * 2 + 1); // series + inside skew
    expect(stat.days.size).toBe(LEADER_TICK_MIN_DAYS);
  });
});

describe('leaderTickBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'leader-tick-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose watch/leader-tick.log carries the given lines. */
  async function runsDir(name: string, rows: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'watch'), { recursive: true });
    await writeFile(join(dir, 'watch', 'leader-tick.log'), rows.join('\n') + '\n');
    return dir;
  }

  it('emits an item when every scheduled tick exits on a held lock with no heartbeat', async () => {
    const dir = await runsDir('runs-starved', series(LOCK_BUSY, LEADER_TICK_MIN_DAYS, 3));
    const items = await leaderTickBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'leader-tick' });
    expect(item!.id).toMatch(/^fleet-leader-tick-[0-9a-f]{16}$/);
    expect(item!.title).toContain('starved');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('watch/leader-tick.log');
    expect(item!.prompt).toContain('tick lock busy');
    expect(item!.prompt).toContain('leader-tick.lock');
    expect(item!.prompt).toContain('lockf');
    expect(item!.prompt).toContain('flock');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits nothing for lock-busy alone when a heartbeat proves the tick alive', async () => {
    const rows = [...series(LOCK_BUSY, LEADER_TICK_MIN_DAYS, 3), line(HEARTBEAT, 3_600_000)];
    const dir = await runsDir('runs-contended', rows);
    expect(await leaderTickBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).toEqual([]);
  });

  it('emits items for recurring plan failures, restock failures and the missing restock input', async () => {
    const dir = await runsDir('runs-adverse', [
      ...series(PLAN_FAIL, LEADER_TICK_MIN_DAYS, 2),
      ...series(RESTOCK_FAIL, LEADER_TICK_MIN_DAYS, 2),
      ...series(RESTOCK_MISSING, LEADER_TICK_MIN_DAYS, 2),
      line(HEARTBEAT, 3_600_000),
    ]);
    const items = await leaderTickBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(3);
    expect(new Set(items.map((i) => i.id)).size).toBe(3);
    const byTitle = items.map((i) => i.title).join(' ');
    expect(byTitle).toContain('plan');
    expect(byTitle).toContain('nonzero');
    expect(byTitle).toContain('missing or symlinked');
    const planItem = items.find((i) => i.title.includes('plan'))!;
    expect(planItem.prompt).toContain('broker_down');
    expect(planItem.prompt).toContain('plan ok=False');
    const restockItem = items.find((i) => i.title.includes('nonzero'))!;
    expect(restockItem.prompt).toContain('rc=<nonzero>');
    expect(restockItem.prompt).toContain('Exit codes recorded');
    const missingItem = items.find((i) => i.title.includes('missing'))!;
    expect(missingItem.prompt).toContain('restock.py missing or symlink');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits nothing for missing evidence, another repository, or below-bar verdicts', async () => {
    expect(await leaderTickBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await leaderTickBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of adverse verdicts is an ordinary bad stretch, not recurring evidence.
    const quiet = [line(PLAN_FAIL, 3_600_000), line(HEARTBEAT, 7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await leaderTickBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Enough fails, one UTC day only.
    const oneDay = series(RESTOCK_FAIL, 1, LEADER_TICK_MIN_FAILS + 2);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await leaderTickBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    // KILL stops, heartbeats and ok verdicts alone never emit.
    const clean = [line(STOP_KILL, 3_600_000), line(HEARTBEAT, 1_800_000), line(PLAN_OK, 7_200_000), line(RESTOCK_OK, 5_400_000), line(READY_BACKUP, 9_000_000)];
    const dirClean = await runsDir('runs-clean', clean);
    expect(await leaderTickBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirClean, now: NOW })).toEqual([]);

    expect(await leaderTickBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await leaderTickBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('honours the journalPath override and the item limit', async () => {
    const rows = series(RESTOCK_FAIL, LEADER_TICK_MIN_DAYS, 2);
    const dir = await runsDir('runs-limit', rows);
    const journal = join(dir, 'watch', 'leader-tick.log');
    const direct = await leaderTickBacklogItems({ repo: 'ashlrai/phantom', journalPath: journal, now: NOW });
    expect(direct).toHaveLength(1);
    const limited = await leaderTickBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW, limit: 1 });
    expect(limited).toHaveLength(1);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const dir = await runsDir('runs-stable', series(LOCK_BUSY, LEADER_TICK_MIN_DAYS, 2));
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await leaderTickBacklogItems(opts);
    const second = await leaderTickBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = series(RESTOCK_FAIL, LEADER_TICK_MIN_DAYS, 2);
    // Pad the journal past the 4 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(5 * 1024 * 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'watch', 'leader-tick.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await leaderTickBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('appends leader-tick items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(join(runs, 'watch'), { recursive: true });
      await writeFile(join(runs, 'watch', 'leader-tick.log'), series(RESTOCK_FAIL, LEADER_TICK_MIN_DAYS, 2).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const tickItems = first.items.filter((i) => i.id.startsWith('fleet-leader-tick-'));
      expect(tickItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(tickItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-leader-tick-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-leader-tick-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
