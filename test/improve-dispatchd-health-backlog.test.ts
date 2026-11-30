import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  dispatchdHealthBacklogItems,
  dispatchdHealthCells,
  foldDispatchdHealthRows,
  parseDispatchdHealthLog,
  DISPATCHD_HEALTH_MIN_DAYS,
  DISPATCHD_HEALTH_MIN_ROWS,
  DISPATCHD_HEALTH_WINDOW_MS,
} from '../src/core/improve/dispatchd-health-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-dispatchd-health-')));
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
const err = (days: number, label: string, subject: string, exc = 'TypeError', hours = 0): string =>
  line(days, `${label} err ${subject} ${exc}`, hours);
const exc = (days: number, prefix: string, exception = 'OSError', suffix = '', hours = 0): string =>
  line(days, `${prefix} ${exception}${suffix}`, hours);

const logText = (lines: string[]): string => `${lines.join('\n')}\n`;

const writeLog = (content: string | string[]): string => {
  const dir = path.join(home, 'runs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'dispatchd.log');
  fs.writeFileSync(file, Array.isArray(content) ? logText(content) : content);
  return file;
};

/** n rows for one kind spread across `days` distinct UTC days ending yesterday. */
const series = (make: (days: number, hours: number) => string, days: number, perDay = 1): string[] => {
  const rows: string[] = [];
  for (let d = 1; d <= days; d++) {
    for (let i = 0; i < perDay; i++) rows.push(make(d, i * 2));
  }
  return rows;
};

describe('parseDispatchdHealthLog', () => {
  it('parses every pinned degradation kind and drops everything else', () => {
    const rows = parseDispatchdHealthLog(logText([
      'not a stamped line',
      stamp(1) + ' tick run={"a":1} q=3 launched=1 reap=0 pause=false wall=42s',
      stamp(1) + ' TICK total_s=41.2 setup_s=0.1 slowest=reap expired=none',
      stamp(1) + ' SLOW git-fetch 7s',
      stamp(1) + ' SLOW git-fetch interrupted (budget 30.0s), group killed',
      stamp(1) + ' REAP RQ-X-1 (devin)',
      stamp(1) + ' PROCESS_SNAPSHOT unknown; preserving every worker and queue claim',
      stamp(1) + ' postrun_pr err RQ-X-1 OSError',
      stamp(1) + ' POSTRUN_PR error RQ-X-1 publish.sh TimeoutExpired',
      stamp(1) + ' ready.lock busy; tick skipped',
      stamp(1) + ' ready.lock busy; ready.tsv rewrite skipped (launched jobs stay guarded; 2 requeued lines carried over)',
      stamp(1) + ' job_watchdog err RQ-X-1 TypeError',
      stamp(1) + ' batch reap err RQ-X-2 TimeoutError',
      stamp(1) + ' metric finish err RQ-X-3 OSError',
      stamp(1) + ' autobackoff err claude-api ValueError',
      stamp(1) + ' authbackoff err devin KeyError',
      stamp(1) + ' autopilot disk-level write failed PermissionError',
      stamp(1) + ' fleet controller plan failed RuntimeError; freezing to floors',
      stamp(1) + ' fleet controller state write failed OSError',
      stamp(1) + ' backpressure write failed OSError',
      stamp(1) + ' repo freshness snapshot unavailable',
      stamp(1) + ' restock budget exhausted or unavailable; launching existing ready claims',
      stamp(1) + ' disk maintenance unavailable: disk-growth.py',
      stamp(1) + ' worktree maintenance budget exhausted; deferred',
      // malformed variants of real kinds — dropped, never guessed:
      stamp(1) + ' job_watchdog err RQ-X-1',
      stamp(1) + ' job_watchdog err RQ-X-1 not an identifier',
      stamp(1) + ' fleet controller plan failed RuntimeError',
      stamp(1) + ' repo freshness snapshot unavailable now',
      stamp(1) + ' disk maintenance unavailable:',
      '2026-13-40 99:99:99 job_watchdog err RQ-X-1 TypeError',
      stamp(1) + ' job_watchdog err ../evil TypeError',
    ]));
    expect(rows.map((r) => r.kind)).toEqual([
      'job-watchdog', 'batch-reap', 'metric-finish', 'autobackoff', 'authbackoff',
      'autopilot-disk-level', 'fleet-controller-plan', 'fleet-controller-state',
      'backpressure', 'repo-freshness', 'restock-budget', 'disk-maintenance',
      'worktree-maintenance',
    ]);
    expect(rows[0]).toMatchObject({ subject: 'RQ-X-1', detail: 'TypeError' });
    expect(rows[3]).toMatchObject({ subject: 'claude-api', detail: 'ValueError' });
    expect(rows[6]).toMatchObject({ detail: 'RuntimeError' });
    expect(rows[11]).toMatchObject({ detail: 'disk-growth.py' });
    expect(rows[9]!.detail).toBeNull();
  });

  it('drops rows with unparseable timestamps', () => {
    const rows = parseDispatchdHealthLog(logText([
      '2026-13-40 99:99:99 job_watchdog err RQ-X-1 TypeError',
      stamp(1) + ' job_watchdog err RQ-X-1 TypeError',
    ]));
    expect(rows).toHaveLength(1);
  });
});

describe('foldDispatchdHealthRows', () => {
  it('keys lane cells per lane and aggregates job cells across jobs', () => {
    const fold = foldDispatchdHealthRows(parseDispatchdHealthLog(logText([
      err(1, 'autobackoff', 'claude', 'ValueError'),
      err(2, 'autobackoff', 'claude', 'ValueError'),
      err(3, 'autobackoff', 'claude', 'ValueError'),
      err(1, 'autobackoff', 'devin', 'OSError'),
      err(2, 'autobackoff', 'devin', 'OSError'),
      err(1, 'job_watchdog', 'RQ-A-1', 'TypeError'),
      err(2, 'job_watchdog', 'RQ-B-2', 'TypeError'),
      err(3, 'job_watchdog', 'RQ-C-3', 'TimeoutError'),
    ])), NOW.getTime());
    const cells = dispatchdHealthCells(fold);
    // claude has 3 rows/3 days → emits; devin has 2 rows/2 days → below row bar.
    expect(cells.map((c) => `${c.kind}:${c.lane ?? ''}`)).toEqual(['autobackoff:claude', 'job-watchdog:']);
    const watchdog = cells[1]!;
    expect(watchdog.jobs.size).toBe(3);
    expect(watchdog.details).toEqual(['TypeError', 'TimeoutError']);
  });

  it('drops rows outside the window and past the future skew', () => {
    const old = DISPATCHD_HEALTH_WINDOW_MS / 86_400_000 + 1;
    const fold = foldDispatchdHealthRows(parseDispatchdHealthLog(logText([
      err(1, 'job_watchdog', 'RQ-A-1'), err(2, 'job_watchdog', 'RQ-B-2'), err(3, 'job_watchdog', 'RQ-C-3'),
      err(old, 'batch reap', 'RQ-D-4'), err(old + 1, 'batch reap', 'RQ-E-5'), err(old + 2, 'batch reap', 'RQ-F-6'),
      err(-1, 'metric finish', 'RQ-G-7'), err(-2, 'metric finish', 'RQ-H-8'), err(-4, 'metric finish', 'RQ-I-9'),
    ])), NOW.getTime());
    const cells = dispatchdHealthCells(fold);
    expect(cells.map((c) => c.kind)).toEqual(['job-watchdog']);
  });
});

describe('dispatchdHealthBacklogItems', () => {
  it('turns recurring per-job sweep failures into one aggregated item', async () => {
    const items = await dispatchdHealthBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog(series((d, h) => err(d, 'job_watchdog', `RQ-JOB-${d}-${h}`, 'TypeError', h), 3)),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^dispatchd-health-job-watchdog-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'dispatchd-health' });
    expect(item.title).toContain('watchdog');
    expect(item.prompt).toContain('dispatchd.log');
    expect(item.prompt).toContain('job_watchdog()');
    expect(item.prompt).toContain('3 degradation row(s)');
    expect(item.prompt).toContain('distinct job(s)');
    expect(item.prompt).toContain("'TypeError'");
    expect(item.prompt).toContain('no-change');
  });

  it('emits one item per lane for the backoff scans', async () => {
    const items = await dispatchdHealthBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        ...series((d, h) => err(d, 'autobackoff', 'claude', 'ValueError', h), 3),
        ...series((d, h) => err(d, 'authbackoff', 'devin', 'KeyError', h), 3),
      ]),
    });
    expect(items).toHaveLength(2);
    const claude = items.find((i) => i.title.includes('claude'))!;
    const devin = items.find((i) => i.title.includes('devin'))!;
    expect(claude.id).toMatch(/^dispatchd-health-autobackoff-claude-[0-9a-f]{16}$/);
    expect(devin.id).toMatch(/^dispatchd-health-authbackoff-devin-[0-9a-f]{16}$/);
    expect(claude.prompt).toContain("lane 'claude'");
    expect(claude.prompt).toContain('ab_scan(lane)');
    expect(devin.prompt).toContain('.authfail.seen');
  });

  it('folds write-failure and availability kinds with their recorded details', async () => {
    const items = await dispatchdHealthBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        ...series((d) => exc(d, 'fleet controller plan failed', 'RuntimeError', '; freezing to floors'), 3),
        ...series((d) => exc(d, 'backpressure write failed', 'OSError'), 3),
        ...series((d) => line(d, 'disk maintenance unavailable: wt_closed_prune.py'), 3),
        ...series((d) => line(d, 'worktree maintenance budget exhausted; deferred'), 3),
      ]),
    });
    expect(items).toHaveLength(4);
    const plan = items.find((i) => i.id.includes('fleet-controller-plan'))!;
    expect(plan.prompt).toContain('freezes the plan to floors');
    expect(plan.prompt).toContain("'RuntimeError'");
    const disk = items.find((i) => i.id.includes('disk-maintenance'))!;
    expect(disk.prompt).toContain("'wt_closed_prune.py'");
    const worktree = items.find((i) => i.id.includes('worktree-maintenance'))!;
    expect(worktree.prompt).toContain('WORKTREE_REAP_BUDGET_S');
  });

  it('keeps cells quiet below the row or day bar', async () => {
    const few = await dispatchdHealthBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        err(1, 'job_watchdog', 'RQ-A-1'), err(3, 'job_watchdog', 'RQ-B-2'),
      ]),
    });
    expect(few).toEqual([]);
    const oneDay = await dispatchdHealthBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        err(1, 'job_watchdog', 'RQ-A-1'), err(1, 'job_watchdog', 'RQ-B-2', 'TypeError', 2), err(1, 'job_watchdog', 'RQ-C-3', 'TypeError', 4),
      ]),
    });
    expect(oneDay).toEqual([]);
    expect(DISPATCHD_HEALTH_MIN_ROWS).toBe(3);
    expect(DISPATCHD_HEALTH_MIN_DAYS).toBe(2);
  });

  it('never folds lines sibling feeds or reports already own', async () => {
    const items = await dispatchdHealthBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog([
        ...series((d) => line(d, 'postrun_pr err RQ-X-1 OSError'), 3),
        ...series((d) => line(d, 'POSTRUN_PR error RQ-X-1 publish.sh TimeoutExpired'), 3),
        ...series((d) => line(d, 'PROCESS_SNAPSHOT unknown; preserving every worker and queue claim'), 3),
        ...series((d) => line(d, 'ready.lock busy; tick skipped'), 3),
        ...series((d) => line(d, `SLOW git-fetch interrupted (budget 30.0s), group killed`), 3),
        ...series((d) => line(d, 'TICK total_s=41.2 setup_s=0.1 slowest=reap expired=reap,worktree_reap'), 3),
        ...series((d) => line(d, 'tick run={"a":1} q=3 launched=1 reap=0 pause=false wall=42s'), 3),
      ]),
    });
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    const file = writeLog(series((d) => err(d, 'job_watchdog', `RQ-J-${d}`), 3));
    expect(await dispatchdHealthBacklogItems({ repo: 'ashlrai/lexicon', logPath: file, now: NOW })).toEqual([]);
    expect(await dispatchdHealthBacklogItems({ repo: '', logPath: file, now: NOW })).toEqual([]);
    const items = await dispatchdHealthBacklogItems({ repo: 'AshlrAI/Phantom', logPath: file, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom' });
  });

  it('yields nothing for a missing or unreadable log', async () => {
    expect(await dispatchdHealthBacklogItems({ repo: REPO, logPath: path.join(home, 'no-such.log'), now: NOW })).toEqual([]);
    const dir = path.join(home, 'runs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'dispatchd.log'), 'garbage\nnot stamped\n');
    expect(await dispatchdHealthBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const file = writeLog(series((d) => err(d, 'job_watchdog', `RQ-J-${d}`), 3));
    const first = await dispatchdHealthBacklogItems({ repo: REPO, logPath: file, now: NOW });
    const second = await dispatchdHealthBacklogItems({ repo: REPO, logPath: file, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('scrubs secret-shaped text out of recorded details before it reaches a prompt', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const items = await dispatchdHealthBacklogItems({
      repo: REPO, now: NOW,
      logPath: writeLog(series((d) => line(d, `disk maintenance unavailable: ${token}`), 3)),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain(token);
    expect(items[0]!.prompt).toContain('[REDACTED]');
  });

  it('reads the default dispatchd.log under the runs dir', async () => {
    process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
    writeLog(series((d) => err(d, 'job_watchdog', `RQ-J-${d}`), 3));
    const items = await dispatchdHealthBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
  });

  it('honours the item limit', async () => {
    const rows = [
      ...series((d) => err(d, 'job_watchdog', `RQ-A-${d}`), 3),
      ...series((d) => err(d, 'batch reap', `RQ-B-${d}`), 3),
      ...series((d) => err(d, 'metric finish', `RQ-C-${d}`), 3),
      ...series((d) => exc(d, 'backpressure write failed'), 3),
    ];
    const all = await dispatchdHealthBacklogItems({ repo: REPO, logPath: writeLog(rows), now: NOW });
    expect(all.length).toBe(4);
    const one = await dispatchdHealthBacklogItems({ repo: REPO, logPath: writeLog(rows), now: NOW, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(all[0]!.id);
  });

  it('appends dispatchd-health items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      writeLog(series((d) => err(d, 'job_watchdog', `RQ-J-${d}`), 3));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const health = first.items.filter((i) => i.id.startsWith('dispatchd-health-'));
      expect(health.length).toBeGreaterThan(0);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(health)).toBe(health.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('dispatchd-health-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('dispatchd-health-'))).toHaveLength(health.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
