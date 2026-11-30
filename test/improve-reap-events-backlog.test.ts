import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  foldReapRows,
  parseReapEventsLog,
  parseReapJournal,
  reapEventsBacklogItems,
} from '../src/core/improve/reap-events-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-reap-events-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const pad = (n: number): string => String(n).padStart(2, '0');
/** reap-events.log's local timestamp `days` before NOW (fractional hours via `hours`). */
const stamp = (days: number, hours = 0): string => {
  const d = new Date(NOW.getTime() - days * 86400_000 + hours * 3600_000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const REPO = 'ashlrai/phantom';
const JOB = 'RQ-DVL-TEST-1';

/** One reap-events.log line at `days` before NOW. */
const evLine = (days: number, body: string, hours = 0): string => `${stamp(days, hours)} ${body}`;
const lockReclaimed = (days: number, pid = '1234', hours = 0): string =>
  evLine(days, `LOCK_RECLAIMED pid=${pid}`, hours);
const idleRejected = (days: number, hours = 0): string =>
  evLine(days, 'REAP_IDLE_H_REJECTED using=2', hours);

const logText = (lines: string[]): string => `${lines.join('\n')}\n`;

const writeEvents = (content: string | string[]): string => {
  const dir = path.join(home, 'runs', 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'reap-events.log');
  fs.writeFileSync(file, Array.isArray(content) ? logText(content) : content);
  return file;
};

/** One reap.jsonl row `days` before NOW (ts_epoch is the writer's epoch-seconds stamp). */
const jrow = (days: number, overrides: Record<string, unknown> = {}, hours = 0): string => {
  const atMs = NOW.getTime() - days * 86400_000 + hours * 3600_000;
  const d = new Date(atMs);
  const iso = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+0000`;
  return JSON.stringify({
    event: 'reap_empty',
    job: JOB,
    status: 'done_empty',
    path: `/Users/x/Projects/wt/${JOB}`,
    bytes_freed: 1048576,
    ts: iso,
    ts_epoch: Math.floor(atMs / 1000),
    ...overrides,
  });
};

const journalText = (rows: string[]): string => `${rows.join('\n')}\n`;

const writeJournal = (content: string | string[]): string => {
  const dir = path.join(home, 'runs', 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'reap.jsonl');
  fs.writeFileSync(file, Array.isArray(content) ? journalText(content) : content);
  return file;
};

/** Point both journals at fresh files; returns the option pair. */
const bothJournals = (events: string | string[], journal: string | string[]): { eventsLogPath: string; journalPath: string } => ({
  eventsLogPath: writeEvents(events),
  journalPath: writeJournal(journal),
});

describe('parseReapEventsLog', () => {
  it('parses the documented events and folds unknown lines into unknown-event', () => {
    const rows = parseReapEventsLog(logText([
      'not a stamped line',
      stamp(1) + ' ',
      stamp(1) + ' LOCK_RECLAIMED pid=4242',
      stamp(1) + ' REAP_IDLE_H_REJECTED using=2',
      stamp(1) + ' SOME_FUTURE_EVENT detail here',
    ]));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ kind: 'lock-reclaimed', detail: 'pid=4242' });
    expect(rows[1]).toMatchObject({ kind: 'idle-hours-rejected', detail: 'using=2' });
    expect(rows[2]).toMatchObject({ kind: 'unknown-event', detail: 'SOME_FUTURE_EVENT detail here' });
    expect(Number.isFinite(rows[0]!.atMs)).toBe(true);
    expect(rows[0]!.utcDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('keeps LOCK_RECLAIMED with no pid detail and drops unstamped bodies', () => {
    const rows = parseReapEventsLog(logText([
      stamp(1) + ' LOCK_RECLAIMED',
      'LOCK_RECLAIMED pid=1',
      stamp(1) + '   ',
    ]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'lock-reclaimed', detail: null });
  });
});

describe('parseReapJournal', () => {
  it('parses reap_empty rows and marks inferred status', () => {
    const rows = parseReapJournal(journalText([
      jrow(0, { status: 'done_empty' }),
      jrow(0, { job: 'RQ-DVL-TEST-2', status: 'inferred inferred=12.1' }),
      jrow(0, { job: 'RQ-DVL-TEST-3', status: 'done_noop:10' }),
    ]));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ job: JOB, status: 'done_empty', inferred: false, bytesFreed: 1048576 });
    expect(rows[1]).toMatchObject({ job: 'RQ-DVL-TEST-2', inferred: true });
    expect(rows[2]).toMatchObject({ job: 'RQ-DVL-TEST-3', status: 'done_noop:10', inferred: false });
  });

  it('drops reap successes, malformed lines, bad jobs and unstamped rows', () => {
    const rows = parseReapJournal(journalText([
      jrow(0, { event: 'reap', state: 'MERGED', repo: 'ashlrai/phantom', pr: 42 }),
      'not json',
      jrow(0, { job: 'bad job!' }),
      jrow(0, { ts_epoch: undefined, ts: 'not a date' }),
      jrow(0, { status: '' }),
      jrow(0),
    ]));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.job).toBe(JOB);
  });

  it('falls back to the ts string when ts_epoch is absent', () => {
    const rows = parseReapJournal(journalText([
      JSON.stringify({ event: 'reap_empty', job: JOB, status: 'done_empty', ts: '2026-11-23T10:00:00+00:00' }),
    ]));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.atMs).toBe(Date.parse('2026-11-23T10:00:00+00:00'));
  });
});

describe('reapEventsBacklogItems', () => {
  it('turns recurring reclaimed locks into a lock-reclaimed item', async () => {
    const paths = bothJournals([
      lockReclaimed(1, '111'),
      lockReclaimed(2, '222'),
      lockReclaimed(4, '333'),
    ], []);
    const items = await reapEventsBacklogItems({ repo: REPO, ...paths, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item!.id).toMatch(/^reap-events-lock-reclaimed-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'worktree-reap' });
    expect(item!.prompt).toContain('reap-events.log');
    expect(item!.prompt).toContain('LOCK_RECLAIMED');
    expect(item!.prompt).toContain('3 LOCK_RECLAIMED event(s)');
    expect(item!.prompt).toContain('no-change');
  });

  it('turns recurring idle-hours rejections and unknown events into their own cells', async () => {
    const paths = bothJournals([
      idleRejected(1), idleRejected(2), idleRejected(4),
      evLine(1, 'FUTURE_EVENT x'), evLine(2, 'FUTURE_EVENT y'), evLine(4, 'FUTURE_EVENT z'),
    ], []);
    const items = await reapEventsBacklogItems({ repo: REPO, ...paths, now: NOW });
    expect(items).toHaveLength(2);
    expect(items.some((i) => i.id.startsWith('reap-events-idle-hours-rejected-'))).toBe(true);
    const unknown = items.find((i) => i.id.startsWith('reap-events-unknown-event-'))!;
    expect(unknown).toBeDefined();
    expect(unknown.prompt).toContain('unrecognized event');
    expect(unknown.prompt).toContain('FUTURE_EVENT');
  });

  it('keeps log cells quiet below the row or day bar', async () => {
    const few = bothJournals([lockReclaimed(1), lockReclaimed(3)], []);
    expect(await reapEventsBacklogItems({ repo: REPO, ...few, now: NOW })).toEqual([]);
    const oneDay = bothJournals([
      lockReclaimed(1, '1'), lockReclaimed(1, '2', 2), lockReclaimed(1, '3', 4),
    ], []);
    expect(await reapEventsBacklogItems({ repo: REPO, ...oneDay, now: NOW })).toEqual([]);
  });

  it('emits an inferred-empty item only at three inferred reap_empty rows', async () => {
    const two = bothJournals([], [
      jrow(0, { status: 'inferred inferred=12.1' }),
      jrow(0, { job: 'RQ-DVL-T2', status: 'inferred inferred=12.1' }),
    ]);
    expect(await reapEventsBacklogItems({ repo: REPO, ...two, now: NOW })).toEqual([]);
    const three = bothJournals([], [
      jrow(0, { status: 'inferred inferred=12.1' }),
      jrow(0, { job: 'RQ-DVL-T2', status: 'inferred inferred=12.1' }),
      jrow(0, { job: 'RQ-DVL-T3', status: 'inferred inferred=12.1' }),
      jrow(0, { job: 'RQ-DVL-T4', status: 'done_empty' }),
      jrow(0, { event: 'reap', job: 'RQ-DVL-T5', state: 'MERGED' }),
    ]);
    const items = await reapEventsBacklogItems({ repo: REPO, ...three, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^reap-events-inferred-empty-[0-9a-f]{16}$/);
    expect(items[0]!.prompt).toContain('3 reap_empty row(s)');
    expect(items[0]!.prompt).toContain('inferred=12.1');
    expect(items[0]!.prompt).toContain('self-trim');
  });

  it('never emits on strict done-status reaps alone', async () => {
    const paths = bothJournals([], [
      jrow(0, { status: 'done_empty' }),
      jrow(0, { job: 'RQ-DVL-T2', status: 'done_noop:10' }),
      jrow(0, { job: 'RQ-DVL-T3', status: 'done_noop:12' }),
    ]);
    expect(await reapEventsBacklogItems({ repo: REPO, ...paths, now: NOW })).toEqual([]);
  });

  it('drops event rows outside the 7-day window', async () => {
    const paths = bothJournals([
      lockReclaimed(10), lockReclaimed(11), lockReclaimed(12),
    ], []);
    expect(await reapEventsBacklogItems({ repo: REPO, ...paths, now: NOW })).toEqual([]);
  });

  it('drops event rows stamped past the evaluation-time future skew', async () => {
    const paths = bothJournals([
      lockReclaimed(-1), lockReclaimed(-2), lockReclaimed(-4),
    ], []);
    expect(await reapEventsBacklogItems({ repo: REPO, ...paths, now: NOW })).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    const paths = bothJournals([lockReclaimed(1), lockReclaimed(2), lockReclaimed(4)], []);
    expect(await reapEventsBacklogItems({ repo: 'ashlrai/lexicon', ...paths, now: NOW })).toEqual([]);
    expect(await reapEventsBacklogItems({ repo: '', ...paths, now: NOW })).toEqual([]);
    const items = await reapEventsBacklogItems({ repo: 'AshlrAI/Phantom', ...paths, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom' });
  });

  it('yields nothing when either journal is missing and still folds the other', async () => {
    const eventsOnly = { eventsLogPath: writeEvents([lockReclaimed(1), lockReclaimed(2), lockReclaimed(4)]), journalPath: path.join(home, 'no-such.jsonl') };
    const items = await reapEventsBacklogItems({ repo: REPO, ...eventsOnly, now: NOW });
    expect(items).toHaveLength(1);
    expect(await reapEventsBacklogItems({ repo: REPO, eventsLogPath: path.join(home, 'none.log'), journalPath: path.join(home, 'none.jsonl'), now: NOW })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const events = [lockReclaimed(1), lockReclaimed(2), lockReclaimed(4)];
    const firstPaths = bothJournals(events, []);
    const first = await reapEventsBacklogItems({ repo: REPO, ...firstPaths, now: NOW });
    const secondPaths = bothJournals(events, []);
    const second = await reapEventsBacklogItems({ repo: REPO, ...secondPaths, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('scrubs secret-shaped text out of recorded details before it reaches a prompt', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const paths = bothJournals([
      evLine(1, `FUTURE_EVENT ${token}`),
      evLine(2, 'FUTURE_EVENT other'),
      evLine(4, 'FUTURE_EVENT third'),
    ], []);
    const items = await reapEventsBacklogItems({ repo: REPO, ...paths, now: NOW });
    const unknown = items.find((i) => i.id.startsWith('reap-events-unknown-event-'))!;
    expect(unknown).toBeDefined();
    expect(unknown.prompt).not.toContain(token);
    expect(unknown.prompt).toContain('[REDACTED]');
  });

  it('reads the default journals under the runs dir', async () => {
    process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
    writeEvents([lockReclaimed(1), lockReclaimed(2), lockReclaimed(4)]);
    writeJournal([jrow(0, { status: 'inferred inferred=12.1' }), jrow(0, { job: 'RQ-T2', status: 'inferred inferred=12.1' }), jrow(0, { job: 'RQ-T3', status: 'inferred inferred=12.1' })]);
    const items = await reapEventsBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(2);
    expect(items.some((i) => i.id.startsWith('reap-events-lock-reclaimed-'))).toBe(true);
    expect(items.some((i) => i.id.startsWith('reap-events-inferred-empty-'))).toBe(true);
  });

  it('honours the item limit', async () => {
    const events = [
      ...[lockReclaimed(1), lockReclaimed(2), lockReclaimed(4)],
      ...[idleRejected(1), idleRejected(2), idleRejected(4)],
      ...[evLine(1, 'FUTURE_EVENT a'), evLine(2, 'FUTURE_EVENT b'), evLine(4, 'FUTURE_EVENT c')],
    ];
    const journal = [
      jrow(0, { status: 'inferred inferred=12.1' }),
      jrow(0, { job: 'RQ-T2', status: 'inferred inferred=12.1' }),
      jrow(0, { job: 'RQ-T3', status: 'inferred inferred=12.1' }),
    ];
    const paths = bothJournals(events, journal);
    const all = await reapEventsBacklogItems({ repo: REPO, ...paths, now: NOW });
    expect(all).toHaveLength(4);
    const one = await reapEventsBacklogItems({ repo: REPO, ...paths, now: NOW, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(all[0]!.id);
  });

  it('foldReapRows windows rows and counts empty-mode context', () => {
    const events = parseReapEventsLog(logText([lockReclaimed(1), lockReclaimed(2), lockReclaimed(4)]));
    const empty = parseReapJournal(journalText([jrow(0), jrow(0, { job: 'RQ-X', status: 'inferred inferred=12.1' })]));
    const fold = foldReapRows(events, empty, NOW.getTime());
    expect(fold.lockReclaimed.rows).toBe(3);
    expect(fold.lockReclaimed.days.size).toBe(3);
    expect(fold.inferredEmpty).toHaveLength(1);
    expect(fold.emptyRows).toBe(2);
    const stale = foldReapRows(events, empty, NOW.getTime() - 30 * 86400_000);
    expect(stale.lockReclaimed.rows).toBe(0);
  });

  it('appends reap-events items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      writeEvents([lockReclaimed(1), lockReclaimed(2), lockReclaimed(4)]);
      writeJournal([jrow(0, { status: 'inferred inferred=12.1' }), jrow(0, { job: 'RQ-T2', status: 'inferred inferred=12.1' }), jrow(0, { job: 'RQ-T3', status: 'inferred inferred=12.1' })]);
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('reap-events-'));
      expect(items).toHaveLength(2);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(items.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('reap-events-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('reap-events-'))).toHaveLength(items.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
