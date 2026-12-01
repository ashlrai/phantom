import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  selfhealWatchdogBacklogItems,
  parseSelfhealJournals,
  foldSelfhealEvidence,
  SELFHEAL_MIN_DAYS,
  SELFHEAL_MIN_ROWS,
  SELFHEAL_WINDOW_MS,
} from '../src/core/improve/selfheal-watchdog-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-selfheal-watchdog-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const pad = (n: number): string => String(n).padStart(2, '0');
/** The watchdog's local timestamp `days` before NOW (fractional hours via `hours`). */
const stamp = (days: number, hours = 0): string => {
  const d = new Date(NOW.getTime() - days * 86400_000 + hours * 3600_000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const REPO = 'ashlrai/phantom';

/** The writer's shared verdict tail; age 'none' is lowercase, pid/etime 'None' capitalized. */
const verdict = (age = '412', pid = 'None', etime = 'None'): string =>
  `age_s=${age} interval=30 thresh=90 pid=${pid} etime_s=${etime}`;
const line = (days: number, body: string, hours = 0): string => `${stamp(days, hours)} ${body}`;
const kick = (days: number, reason: string, hours = 0, rc = '0', pid = 'None'): string =>
  line(days, `KICK ai.ashlr.dispatchd reason=${reason} ${verdict('412', pid)} rc=${rc}`, hours);
const skip = (days: number, reason: string, hours = 0, pid = 'None'): string =>
  line(days, `SKIP reason=${reason} ${verdict('412', pid)}`, hours);
const stopped = (days: number, hours = 0, pid = 'None'): string =>
  line(days, `STOPPED ai.ashlr.dispatchd reason=backoff_stopped ${verdict('965', pid)} until=1795146773.0084212`, hours);
const stateLost = (days: number, status = 'missing', hours = 0): string =>
  line(days, `STATE_LOST status=${status} kicks_from_log=12 hold_until=1795146773.0084212`, hours);
const werr = (days: number, exc = 'TimeoutExpired', msg = 'timed out after 15 seconds', hours = 0): string =>
  line(days, `ERROR ${exc}: ${msg}`, hours);

const journalText = (lines: string[]): string => `${lines.join('\n')}\n`;

type Journals = { verdict?: string; verdictPrev?: string; launchd?: string; launchdPrev?: string };
/** Write the watchdog journals under <home>/runs/watch/ and return their paths. */
const writeJournals = (j: Journals): { journalPath: string; launchdPath: string } => {
  const dir = path.join(home, 'runs', 'watch');
  fs.mkdirSync(dir, { recursive: true });
  const journalPath = path.join(dir, 'dispatchd-stale-selfheal.log');
  const launchdPath = path.join(dir, 'dispatchd-stale-selfheal.launchd.log');
  if (j.verdict !== undefined) fs.writeFileSync(journalPath, j.verdict);
  if (j.verdictPrev !== undefined) fs.writeFileSync(`${journalPath}.1`, j.verdictPrev);
  if (j.launchd !== undefined) fs.writeFileSync(launchdPath, j.launchd);
  if (j.launchdPrev !== undefined) fs.writeFileSync(`${launchdPath}.1`, j.launchdPrev);
  return { journalPath, launchdPath };
};

/** n rows for one maker spread across `days` distinct UTC days ending yesterday. */
const series = (make: (days: number, hours: number) => string, days: number, perDay = 1): string[] => {
  const rows: string[] = [];
  for (let d = 1; d <= days; d++) {
    for (let i = 0; i < perDay; i++) rows.push(make(d, i * 2));
  }
  return rows;
};

describe('parseSelfhealJournals', () => {
  it('parses every pinned verdict body and launchd ERROR, dropping the rest', () => {
    const { rows, errors, invalidRows } = parseSelfhealJournals({
      verdict: journalText([
        'not a stamped line',
        kick(1, 'dead_stale'),
        kick(1, 'alive_wedged', 2, '1', '91643'),
        skip(1, 'rate_limited_interval'),
        skip(1, 'rate_limited_hourly'),
        skip(1, 'heartbeat_unreadable', 2, '6450'),
        skip(1, 'state_lost_hold'),
        stopped(2),
        stateLost(3, 'corrupt'),
        // off-contract lines: counted invalid, never guessed
        line(1, 'KICK ai.ashlr.dispatchd reason=dead_stale age_s=412 interval=30 thresh=90 pid=None etime_s=None'), // no rc
        line(1, 'KICK reason=dead_stale age_s=412 interval=30 thresh=90 pid=None etime_s=None rc=0'), // no label
        line(1, 'SKIP reason=dead_stale age_s=412 interval=30 thresh=90 pid=None etime_s=None'), // kick-only reason
        line(1, 'SKIP reason=rate_limited_hourly age_s=412 interval=30 thresh=90 pid=None etime_s=None extra=1'),
        line(1, 'STOPPED ai.ashlr.dispatchd reason=backoff_stopped age_s=965 interval=30 thresh=90 pid=None etime_s=None'), // no until
        line(1, 'STATE_LOST status=Missing kicks_from_log=12 hold_until=None'), // status must be lowercase
        line(1, 'KICK other.label reason=dead_stale age_s=412 interval=30 thresh=90 pid=None etime_s=None rc=0'),
        '2026-13-40 99:99:99 KICK ai.ashlr.dispatchd reason=dead_stale age_s=1 interval=30 thresh=90 pid=None etime_s=None rc=0',
        line(1, 'SOMETHING_ELSE entirely'),
      ]),
      launchd: journalText([
        werr(1),
        werr(2, 'OSError', 'state file write failed'),
        'plain stderr noise without a stamp',
        line(1, 'STATE_LOST status=missing kicks_from_log=1 hold_until=None'), // verdict grammar, wrong journal
      ]),
    });
    expect(rows.map((r) => r.kind)).toEqual([
      'kick', 'kick', 'skip', 'skip', 'skip', 'skip', 'stopped', 'state-lost',
    ]);
    expect(rows[0]).toMatchObject({ verdict: { reason: 'dead_stale', ageS: 412, pid: null, etimeS: null }, rc: 0 });
    expect(rows[1]).toMatchObject({ verdict: { reason: 'alive_wedged', pid: 91643, etimeS: null }, rc: 1 });
    expect(rows[4]).toMatchObject({ verdict: { reason: 'heartbeat_unreadable' } });
    expect(rows[6]!.kind).toBe('stopped');
    expect(rows[6]!.until).toBeCloseTo(1795146773.0084212, 6);
    expect(rows[7]).toMatchObject({ status: 'corrupt' });
    expect(rows[7]!.holdUntil).toBeCloseTo(1795146773.0084212, 6);
    expect(errors.map((e) => e.excType)).toEqual(['TimeoutExpired', 'OSError']);
    expect(errors[0]!.message).toBe('timed out after 15 seconds');
    // 9 off-contract verdict lines + 1 off-contract launchd line.
    expect(invalidRows).toBe(10);
  });

  it('treats a missing timestamp calendar date as invalid, not evidence', () => {
    const { rows, invalidRows } = parseSelfhealJournals({
      verdict: journalText(['2026-02-30 10:00:00 KICK ai.ashlr.dispatchd reason=dead_stale age_s=1 interval=30 thresh=90 pid=None etime_s=None rc=0']),
      launchd: '',
    });
    expect(rows).toHaveLength(0);
    expect(invalidRows).toBe(1);
  });
});

describe('foldSelfhealEvidence', () => {
  it('keys restart cells per recorded reason and tallies context skips without cells', () => {
    const { rows } = parseSelfhealJournals({
      verdict: journalText([
        ...series((d, h) => kick(d, 'dead_stale', h), 3),
        ...series((d, h) => kick(d, 'alive_wedged', h), 2),
        ...series((d, h) => skip(d, 'rate_limited_interval', h), 3),
        ...series((d, h) => skip(d, 'state_lost_hold', h), 3),
        skip(1, 'rate_limited_hourly'),
        skip(2, 'rate_limited_hourly'),
        skip(3, 'rate_limited_hourly'),
        skip(1, 'heartbeat_unreadable', 0, '6450'),
        skip(2, 'heartbeat_unreadable', 0, '6450'),
        skip(3, 'heartbeat_unreadable', 0, '6450'),
      ]),
      launchd: '',
    });
    const fold = foldSelfhealEvidence(rows, [], { nowMs: NOW.getTime() });
    expect(fold.cells.map((c) => `${c.kind}:${c.key}`)).toEqual([
      'restart:dead_stale', 'throttle-hourly:rate_limited_hourly', 'heartbeat-blind:heartbeat_unreadable',
    ]);
    expect(fold.skipInterval).toBe(3);
    expect(fold.skipStateHold).toBe(3);
    const dead = fold.cells[0]!;
    expect(dead.rows).toBe(3);
    expect(dead.days.size).toBe(3);
    expect(dead.maxAgeS).toBe(412);
    // alive_wedged has 2 rows — below the row bar but visible in allCells.
    expect(fold.allCells.get('restart:alive_wedged')!.rows).toBe(2);
    const blind = fold.cells[2]!;
    expect(blind.procSeen).toBe(3);
  });

  it('drops rows outside the window and past the future skew', () => {
    const old = SELFHEAL_WINDOW_MS / 86_400_000 + 1;
    const { rows } = parseSelfhealJournals({
      verdict: journalText([
        ...series((d, h) => kick(d, 'dead_stale', h), 3),
        ...series((d, h) => kick(old + d, 'alive_wedged', h), 3),
        kick(-1, 'alive_wedged'), kick(-2, 'alive_wedged'), kick(-4, 'alive_wedged'),
      ]),
      launchd: '',
    });
    const fold = foldSelfhealEvidence(rows, [], { nowMs: NOW.getTime() });
    expect(fold.cells.map((c) => c.key)).toEqual(['dead_stale']);
    expect(fold.outsideWindow).toBe(6);
    expect(SELFHEAL_MIN_ROWS).toBe(3);
    expect(SELFHEAL_MIN_DAYS).toBe(2);
  });

  it('counts failed kicks inside the restart cell and folds launchd errors per type', () => {
    const { rows, errors } = parseSelfhealJournals({
      verdict: journalText(series((d, h) => kick(d, 'dead_stale', h, '5'), 3)),
      launchd: journalText([
        ...series((d) => werr(d, 'TimeoutExpired'), 3),
        werr(1, 'OSError', 'one-off'),
      ]),
    });
    const fold = foldSelfhealEvidence(rows, errors, { nowMs: NOW.getTime() });
    const restart = fold.cells.find((c) => c.kind === 'restart')!;
    expect(restart.failedKicks).toBe(3);
    expect([...restart.rcValues]).toEqual(['5']);
    // One watchdog-error cell per journal: every exception type folds inside it.
    const errCell = fold.cells.find((c) => c.kind === 'watchdog-error')!;
    expect(errCell.rows).toBe(4);
    expect([...errCell.excTypes].sort()).toEqual(['OSError', 'TimeoutExpired']);
    expect(errCell.samples[0]).toContain('TimeoutExpired');
    expect(fold.errorRecords).toBe(4);
  });
});

describe('selfhealWatchdogBacklogItems', () => {
  it('turns recurring dead_stale kicks into one backlog item', async () => {
    const { journalPath, launchdPath } = writeJournals({
      verdict: journalText(series((d, h) => kick(d, 'dead_stale', h), 3)),
    });
    const items = await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW, journalPath, launchdPath });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^fleet-selfheal-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'dispatchd-selfheal' });
    expect(item.title).toContain('dispatchd');
    expect(item.prompt).toContain('dispatchd-stale-selfheal.log');
    expect(item.prompt).toContain('dead_stale');
    expect(item.prompt).toContain('3 recorded row(s)');
    expect(item.prompt).toContain('no-change');
  });

  it('emits separate cells for each adverse verdict kind', async () => {
    const { journalPath, launchdPath } = writeJournals({
      verdict: journalText([
        ...series((d, h) => kick(d, 'dead_stale', h), 3),
        ...series((d, h) => kick(d, 'alive_wedged', h, '0', '91643'), 3),
        ...series((d, h) => skip(d, 'rate_limited_hourly', h), 3),
        ...series((d, h) => skip(d, 'heartbeat_unreadable', h, '6450'), 3),
        ...series((d, h) => stateLost(d, 'missing', h), 3),
        ...series((d, h) => stateLost(d, 'corrupt', h), 3),
        ...series((d, h) => stopped(d, h), 3),
      ]),
      launchd: journalText(series((d) => werr(d), 3)),
    });
    const items = await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW, journalPath, launchdPath });
    // 2 restart reasons + throttle + heartbeat-blind + 2 state-lost statuses + backoff + watchdog-error.
    expect(items).toHaveLength(8);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const kinds = items.map((i) => i.id);
    expect(new Set(kinds).size).toBe(8);
    const backoff = items.find((i) => i.title.includes('6h backoff'))!;
    expect(backoff.prompt).toContain('STOPPED');
    const blind = items.find((i) => i.title.includes('heartbeat unreadable'))!;
    expect(blind.prompt).toContain('3 eval(s) still found a dispatchd process alive');
    const throttle = items.find((i) => i.title.includes('hourly cap'))!;
    expect(throttle.prompt).toContain('rate_limited_hourly');
    const errItem = items.find((i) => i.title.includes('erroring'))!;
    expect(errItem.prompt).toContain('TimeoutExpired');
  });

  it('keeps cells quiet below the row or day bar and never cells context skips', async () => {
    const { journalPath, launchdPath } = writeJournals({
      verdict: journalText([
        kick(1, 'dead_stale'), kick(3, 'dead_stale'),
        ...series((d, h) => skip(d, 'rate_limited_interval', h), 3),
        ...series((d, h) => skip(d, 'state_lost_hold', h), 3),
      ]),
    });
    const items = await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW, journalPath, launchdPath });
    expect(items).toEqual([]);
    const oneDay = writeJournals({
      verdict: journalText([
        kick(1, 'dead_stale'), kick(1, 'dead_stale', 2), kick(1, 'dead_stale', 4),
      ]),
    });
    expect(await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW, journalPath: oneDay.journalPath, launchdPath: oneDay.launchdPath })).toEqual([]);
  });

  it('folds the .1 rotation generations alongside the live files', async () => {
    const { journalPath, launchdPath } = writeJournals({
      verdict: journalText(series((d, h) => kick(d, 'dead_stale', h), 2)),
      verdictPrev: journalText(series((d, h) => kick(d + 3, 'dead_stale', h), 2)), // days 4-5, still in window
      launchdPrev: journalText(series((d) => werr(d + 3, 'OSError', 'prev gen'), 3)),
    });
    const items = await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW, journalPath, launchdPath });
    expect(items).toHaveLength(2);
    const restart = items.find((i) => i.prompt.includes('dead_stale'))!;
    expect(restart.prompt).toContain('4 recorded row(s)');
    const errItem = items.find((i) => i.prompt.includes('OSError'))!;
    expect(errItem.prompt).toContain('prev gen');
  });

  it('emits only for the fleet repository', async () => {
    const { journalPath, launchdPath } = writeJournals({
      verdict: journalText(series((d, h) => kick(d, 'dead_stale', h), 3)),
    });
    expect(await selfhealWatchdogBacklogItems({ repo: 'ashlrai/lexicon', now: NOW, journalPath, launchdPath })).toEqual([]);
    expect(await selfhealWatchdogBacklogItems({ repo: '', now: NOW, journalPath, launchdPath })).toEqual([]);
    const items = await selfhealWatchdogBacklogItems({ repo: 'AshlrAI/Phantom', now: NOW, journalPath, launchdPath });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom' });
  });

  it('yields nothing for a missing or unreadable primary verdict log', async () => {
    expect(await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW, journalPath: path.join(home, 'no-such.log'), launchdPath: path.join(home, 'no-such-launchd.log') })).toEqual([]);
    // A directory at the journal path reads 'not-file' — unknown stays unknown.
    const watchDir = path.join(home, '.ashlr-runs', 'watch');
    fs.mkdirSync(path.join(watchDir, 'dispatchd-stale-selfheal.log'), { recursive: true });
    expect(await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const { journalPath, launchdPath } = writeJournals({
      verdict: journalText(series((d, h) => kick(d, 'dead_stale', h), 3)),
    });
    const first = await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW, journalPath, launchdPath });
    const second = await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW, journalPath, launchdPath });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('scrubs secret-shaped text out of recorded launchd messages before it reaches a prompt', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const { journalPath, launchdPath } = writeJournals({
      launchd: journalText(series((d) => werr(d, 'RuntimeError', `token ${token} leaked`), 3)),
    });
    const items = await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW, journalPath, launchdPath });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain(token);
    expect(items[0]!.prompt).toContain('[REDACTED]');
  });

  it('reads the default journals under <runs>/watch via ASHLR_RUNS_DIR', async () => {
    process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
    writeJournals({ verdict: journalText(series((d, h) => kick(d, 'dead_stale', h), 3)) });
    const items = await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
  });

  it('honours the item limit', async () => {
    const verdict = journalText([
      ...series((d, h) => kick(d, 'dead_stale', h), 3),
      ...series((d, h) => kick(d, 'alive_wedged', h), 3),
      ...series((d, h) => skip(d, 'rate_limited_hourly', h), 3),
    ]);
    const first = writeJournals({ verdict });
    const all = await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW, journalPath: first.journalPath, launchdPath: first.launchdPath });
    expect(all).toHaveLength(3);
    const second = writeJournals({ verdict });
    const one = await selfhealWatchdogBacklogItems({ repo: REPO, now: NOW, journalPath: second.journalPath, launchdPath: second.launchdPath, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(all[0]!.id);
  });

  it('appends selfheal-watchdog items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      writeJournals({ verdict: journalText(series((d, h) => kick(d, 'dead_stale', h), 3)) });
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const selfheal = first.items.filter((i) => i.id.startsWith('fleet-selfheal-'));
      expect(selfheal.length).toBeGreaterThan(0);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(selfheal)).toBe(selfheal.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-selfheal-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-selfheal-'))).toHaveLength(selfheal.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
