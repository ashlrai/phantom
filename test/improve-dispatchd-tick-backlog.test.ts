import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  dispatchdTickBacklogItems,
  foldDispatchdTickEvents,
  parseDispatchdTickLog,
  wallTrend,
  WALL_TREND_MIN_HALF_SAMPLES,
} from '../src/core/improve/dispatchd-tick-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-dispatchd-tick-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const pad = (n: number): string => String(n).padStart(2, '0');
/** dispatchd.log's local timestamp `days` before NOW (fractional hours via `hours`). */
const stamp = (days: number, hours = 0): string => {
  const d = new Date(NOW.getTime() - days * 86400_000 + hours * 3600_000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const REPO = 'ashlrai/phantom';

/** One dispatchd.log line at `days` before NOW. */
const line = (days: number, body: string, hours = 0): string => `${stamp(days, hours)} ${body}`;
const tick = (days: number, wall = 30, q = 4, hours = 0): string =>
  line(days, `tick run={"codex":2,"devin":1} q=${q} launched=1 reap=0 pause=False wall=${wall}s`, hours);
const tickSummary = (days: number, expired: string, hours = 0): string =>
  line(days, `TICK total_s=12.345 setup_s=0.100 budget_read_s=2.000 queue_parse_s=1.500 slowest=launch expired=${expired}`, hours);
const slow = (days: number, name: string, secs: number, hours = 0): string =>
  line(days, `SLOW ${name} ${secs}s`, hours);
const slowKilled = (days: number, name: string, budget: number, hours = 0): string =>
  line(days, `SLOW ${name} interrupted (budget ${budget}.0s), group killed`, hours);
const slowKilledCandidate = (days: number, name: string, secs: number, hours = 0): string =>
  line(days, `SLOW ${name} timeout ${secs}s, group killed`, hours);

const logText = (lines: string[]): string => `${lines.join('\n')}\n`;

const writeLog = (content: string | string[]): string => {
  const dir = path.join(home, 'runs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'dispatchd.log');
  fs.writeFileSync(file, Array.isArray(content) ? logText(content) : content);
  return file;
};

/** Three expired=launch TICK summaries across three UTC days — recurring phase aborts. */
const launchExpiredRows = (): string[] => [
  tickSummary(1, 'launch'),
  tickSummary(2, 'launch'),
  tickSummary(4, 'launch'),
];

/** Three SLOW git rows (two completed, one killed) across three UTC days. */
const gitSlowRows = (): string[] => [
  slow(1, 'git', 12),
  slow(2, 'git', 9),
  slowKilled(4, 'git', 30),
];

/** `n` completed-tick lines at `wall` seconds spread over `spanDays` UTC days ending `endDays` ago. */
const wallRows = (n: number, wall: number, endDays: number, spanDays: number): string[] => {
  const rows: string[] = [];
  for (let i = 0; i < n; i++) {
    rows.push(tick(endDays + Math.floor((i * spanDays) / n), wall, 4, (i % 6) * 2));
  }
  return rows;
};

describe('parseDispatchdTickLog', () => {
  it('parses every documented telemetry family and drops malformed lines', () => {
    const events = parseDispatchdTickLog(logText([
      'not a stamped line',
      stamp(1) + ' tick heartbeat',
      stamp(1) + ' POSTRUN_PR published RQ-X-1 https://example.com',
      stamp(1) + ' TICK total_s=abc slowest=launch expired=none',
      stamp(1) + ' tick run={} q=x launched=1 reap=0 pause=False wall=5s',
      tick(1, 42, 7),
      tickSummary(1, 'none'),
      tickSummary(1, 'launch'),
      tickSummary(1, 'worktree_reap,status'),
      slow(1, 'git', 12),
      slowKilled(1, 'gh', 20),
      slowKilledCandidate(1, 'phm', 15),
      stamp(1) + ' SLOW ../escape 9s',
      stamp(1) + ' SLOW git notanumber',
      stamp(1) + ' SLOW ',
      '2026-13-40 99:99:99 SLOW git 9s',
    ]));
    expect(events.map((e) => e.kind)).toEqual(['tick', 'expired', 'expired', 'expired', 'slow', 'slow', 'slow']);
    const tickEvent = events[0]!;
    expect(tickEvent.kind).toBe('tick');
    if (tickEvent.kind === 'tick') {
      expect(tickEvent.wallSecs).toBe(42);
      expect(tickEvent.queueDepth).toBe(7);
    }
    const expired = events.filter((e) => e.kind === 'expired').map((e) => (e.kind === 'expired' ? e.phase : ''));
    expect(expired).toEqual(['launch', 'worktree_reap', 'status']);
    const slows = events.filter((e) => e.kind === 'slow');
    expect(slows.map((e) => (e.kind === 'slow' ? `${e.name}:${e.killed}` : ''))).toEqual(['git:false', 'gh:true', 'phm:true']);
    expect(events.every((e) => Number.isFinite(e.atMs))).toBe(true);
  });

  it('ignores TICK summaries whose shape drifts from the writer grammar', () => {
    const events = parseDispatchdTickLog(logText([
      stamp(1) + ' TICK total_s=12.3 slowest=launch',
      stamp(1) + ' TICK total_s=12.3 expired=launch',
      stamp(1) + ' TICK something_else=1 slowest=launch expired=none',
    ]));
    expect(events).toEqual([]);
  });
});

describe('foldDispatchdTickEvents', () => {
  it('aggregates expired phases, slow names and wall samples inside the window', () => {
    const fold = foldDispatchdTickEvents(parseDispatchdTickLog(logText([
      ...launchExpiredRows(),
      ...gitSlowRows(),
      tick(1, 30), tick(2, 30), tick(4, 30),
      tickSummary(10, 'launch'), // outside the 7-day window
    ])), NOW.getTime());
    expect(fold.expiredPhases.get('launch')!.rows).toBe(3);
    expect(fold.slowCalls.get('git')!.slow).toBe(2);
    expect(fold.slowCalls.get('git')!.killed).toBe(1);
    expect(fold.slowCalls.get('git')!.maxSecs).toBe(30);
    expect(fold.walls).toHaveLength(3);
  });

  it('drops events outside the window and past the future skew', () => {
    const fold = foldDispatchdTickEvents(parseDispatchdTickLog(logText([
      ...launchExpiredRows(),
      tickSummary(-1, 'launch'), // one day in the future — beyond the skew
      tick(-2, 30),
    ])), NOW.getTime());
    expect(fold.expiredPhases.get('launch')!.rows).toBe(3);
    expect(fold.walls).toHaveLength(0);
  });
});

describe('wallTrend', () => {
  it('detects a sustained wall-time increase across the samples span', () => {
    const events = parseDispatchdTickLog(logText([
      ...wallRows(WALL_TREND_MIN_HALF_SAMPLES + 2, 10, 4, 3),  // early half: ~10s on days 4-6
      ...wallRows(WALL_TREND_MIN_HALF_SAMPLES + 2, 35, 1, 2), // late half: ~35s across days 1-2
    ]));
    const trend = wallTrend(foldDispatchdTickEvents(events, NOW.getTime()));
    expect(trend).not.toBeNull();
    expect(trend!.earlyMedian).toBe(10);
    expect(trend!.lateMedian).toBe(35);
    expect(trend!.lateDays).toBeGreaterThanOrEqual(2);
  });

  it('stays quiet on flat walls, thin samples and a one-day late half', () => {
    const flat = parseDispatchdTickLog(logText([
      ...wallRows(8, 20, 4, 3),
      ...wallRows(8, 22, 1, 2),
    ]));
    expect(wallTrend(foldDispatchdTickEvents(flat, NOW.getTime()))).toBeNull();

    const thin = parseDispatchdTickLog(logText(wallRows(4, 10, 4, 3).concat(wallRows(4, 40, 1, 2))));
    expect(wallTrend(foldDispatchdTickEvents(thin, NOW.getTime()))).toBeNull();

    const oneDay = parseDispatchdTickLog(logText([
      ...wallRows(8, 10, 3, 0),
      // Eight late-half ticks all stamped on the same local day —
      // identical timestamps keep them on one UTC day in any zone.
      ...Array.from({ length: 8 }, () => tick(1, 40)),
    ]));
    const fold = foldDispatchdTickEvents(oneDay, NOW.getTime());
    const late = fold.walls.filter((w) => w.wallSecs === 40);
    expect(late).toHaveLength(8);
    expect(new Set(late.map((w) => w.utcDay)).size).toBe(1);
    expect(wallTrend(fold)).toBeNull();
  });
});

describe('dispatchdTickBacklogItems', () => {
  it('turns recurring phase aborts into a phase-expired item and deferrals into their own cell', async () => {
    const items = await dispatchdTickBacklogItems({
      repo: REPO,
      logPath: writeLog([
        ...launchExpiredRows(),
        tickSummary(1, 'worktree_reap'),
        tickSummary(2, 'worktree_reap'),
        tickSummary(4, 'worktree_reap'),
      ]),
      now: NOW,
    });
    expect(items).toHaveLength(2);
    const [expired, deferred] = items;
    expect(expired!.id).toMatch(/^dispatchd-tick-phase-expired-[0-9a-f]{16}$/);
    expect(deferred!.id).toMatch(/^dispatchd-tick-maintenance-deferred-[0-9a-f]{16}$/);
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item).toMatchObject({ area: 'dispatchd-tick', repo: REPO });
      expect(item.prompt).toContain('dispatchd.log');
      expect(item.prompt).toContain('contrib/mac/dispatchd.py');
      expect(item.prompt).toContain('no-change');
    }
    expect(expired!.priority).toBe(2);
    expect(expired!.prompt).toContain("'launch'");
    expect(expired!.prompt).toContain('SystemExit');
    expect(deferred!.prompt).toContain('worktree_reap');
    expect(deferred!.prompt).toContain('MaintenanceDeadline');
  });

  it('keeps phase cells quiet below the row or day bar', async () => {
    const few = await dispatchdTickBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([tickSummary(1, 'launch'), tickSummary(3, 'launch')]),
    });
    expect(few).toEqual([]);
    const oneDay = await dispatchdTickBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        tickSummary(1, 'launch'),
        tickSummary(1, 'launch', 2),
        tickSummary(1, 'launch', 4),
      ]),
    });
    expect(oneDay).toEqual([]);
  });

  it('folds recurring SLOW call names with the completed/killed split', async () => {
    const items = await dispatchdTickBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog(gitSlowRows()),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^dispatchd-tick-slow-call-[0-9a-f]{16}$/);
    expect(item.prompt).toContain("'git'");
    expect(item.prompt).toContain('2 completed call(s) over five seconds');
    expect(item.prompt).toContain('1 killed at budget');
    expect(item.prompt).toContain('30s');
  });

  it('folds the candidate kill spelling and keeps distinct names in distinct cells', async () => {
    const items = await dispatchdTickBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        slowKilledCandidate(1, 'restock.sh', 30),
        slowKilledCandidate(2, 'restock.sh', 30),
        slowKilledCandidate(4, 'restock.sh', 30),
        slow(1, 'gh', 8), slow(2, 'gh', 9), slow(4, 'gh', 7),
      ]),
    });
    expect(items).toHaveLength(2);
    const restock = items.find((i) => i.prompt.includes('restock.sh'))!;
    expect(restock.prompt).toContain('0 completed call(s) over five seconds');
    expect(restock.prompt).toContain('3 killed at budget');
    const gh = items.find((i) => i.prompt.includes("'gh'"))!;
    expect(gh.prompt).toContain('3 completed call(s) over five seconds');
    expect(gh.prompt).not.toContain('killed at their timeout');
  });

  it('emits the wall-trend cell only when the recorded medians reproduce the bar', async () => {
    const trending = await dispatchdTickBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([...wallRows(8, 10, 4, 3), ...wallRows(8, 35, 1, 2)]),
    });
    const trendItem = trending.find((i) => i.id.startsWith('dispatchd-tick-wall-trend-'));
    expect(trendItem).toBeDefined();
    expect(trendItem!.prompt).toContain('median wall is 10.0s');
    expect(trendItem!.prompt).toContain("recent half's is 35.0s");
    expect(trendItem!.prompt).toContain('3.5×');

    const flat = await dispatchdTickBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([...wallRows(8, 20, 4, 3), ...wallRows(8, 22, 1, 2)]),
    });
    expect(flat.find((i) => i.id.startsWith('dispatchd-tick-wall-trend-'))).toBeUndefined();
  });

  it('emits only for the fleet repository', async () => {
    const file = writeLog([...launchExpiredRows(), ...gitSlowRows()]);
    expect(await dispatchdTickBacklogItems({ repo: 'ashlrai/lexicon', logPath: file, now: NOW })).toEqual([]);
    expect(await dispatchdTickBacklogItems({ repo: '', logPath: file, now: NOW })).toEqual([]);
    const items = await dispatchdTickBacklogItems({ repo: 'AshlrAI/Phantom', logPath: file, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom' });
  });

  it('yields nothing for a missing or unreadable log', async () => {
    expect(await dispatchdTickBacklogItems({ repo: REPO, logPath: path.join(home, 'no-such.log'), now: NOW })).toEqual([]);
    const dir = path.join(home, 'runs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'dispatchd.log'), 'garbage\nnot stamped\n');
    expect(await dispatchdTickBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const file = writeLog([...launchExpiredRows(), ...gitSlowRows()]);
    const first = await dispatchdTickBacklogItems({ repo: REPO, logPath: file, now: NOW });
    const second = await dispatchdTickBacklogItems({ repo: REPO, logPath: file, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('reads the default dispatchd.log under the runs dir', async () => {
    process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
    writeLog(launchExpiredRows());
    const items = await dispatchdTickBacklogItems({ repo: REPO, now: NOW });
    expect(items.some((i) => i.id.startsWith('dispatchd-tick-phase-expired-'))).toBe(true);
  });

  it('honours the item limit', async () => {
    const rows: string[] = [
      ...launchExpiredRows(),
      tickSummary(1, 'admission'), tickSummary(2, 'admission'), tickSummary(4, 'admission'),
      tickSummary(1, 'status'), tickSummary(2, 'status'), tickSummary(4, 'status'),
      ...gitSlowRows(),
    ];
    const items = await dispatchdTickBacklogItems({ repo: REPO, logPath: writeLog(rows), now: NOW, limit: 2 });
    expect(items).toHaveLength(2);
  });

  it('appends dispatchd-tick items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      writeLog([...launchExpiredRows(), ...gitSlowRows()]);
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const mine = first.items.filter((i) => i.id.startsWith('dispatchd-tick-'));
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.some((i) => i.id.startsWith('dispatchd-tick-phase-expired-'))).toBe(true);
      expect(mine.some((i) => i.id.startsWith('dispatchd-tick-slow-call-'))).toBe(true);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(mine)).toBe(mine.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('dispatchd-tick-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('dispatchd-tick-'))).toHaveLength(mine.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
