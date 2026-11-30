import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLANNER_PASS_BACKLOG_MAX_ITEMS,
  foldPlannerPassEvidence,
  plannerPassBacklogItems,
  type PlannerLeaderRow,
} from '../src/core/improve/planner-pass-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

/** Fixed evaluation instant; fixture timestamps are epoch ms like the ledgers' stamps. */
const NOW_MS = Date.parse('2026-11-23T12:00:00.000Z');
const REPO = 'ashlrai/phantom';

/** Local wall-clock stamp in the dispatch-events.log dialect localTimestamp reads. */
const localStamp = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/** One dispatch-events.log line; kind defaults to LEADER. */
const eventLine = (ms: number, rest: string, kind = 'LEADER'): string => `${localStamp(ms)} ${kind} ${rest}`;

/** Three failure stamps on three distinct UTC days inside the 7-day window. */
const FAILURE_MS = [
  Date.parse('2026-11-20T08:00:00.000Z'),
  Date.parse('2026-11-21T09:00:00.000Z'),
  Date.parse('2026-11-22T10:00:00.000Z'),
];

const leaderRow = (ms: number, failed: boolean, executor = 'codex'): PlannerLeaderRow => ({
  at: new Date(ms).toISOString(),
  failed,
  executor,
});

/** The recurring-failure fixture: three rc= rows on three UTC days plus healthy rows around them. */
function failureEvents(executor = 'codex'): string[] {
  return [
    eventLine(Date.parse('2026-11-19T07:00:00.000Z'), `${executor} ok`),
    eventLine(FAILURE_MS[0]!, `${executor} rc=1`),
    eventLine(Date.parse('2026-11-20T12:00:00.000Z'), 'fixups=3 bets=1'),
    eventLine(FAILURE_MS[1]!, `${executor} rc=0`), // the Oct 31 shape: rc=0 still fails
    eventLine(FAILURE_MS[2]!, `${executor} rc=124`),
    `${localStamp(Date.parse('2026-11-22T11:00:00.000Z'))} PLANNER_TICK run reason=low-supply phx=3 free=2`,
    `${localStamp(Date.parse('2026-11-22T11:30:00.000Z'))} OPUS-LEADER rc=1`,
    'not-a-event-row',
  ];
}

describe('foldPlannerPassEvidence', () => {
  it('applies the recurrence bars per executor and orders cells by failures', () => {
    const rows: PlannerLeaderRow[] = [
      ...FAILURE_MS.map((ms) => leaderRow(ms, true, 'codex')),
      leaderRow(Date.parse('2026-11-22T11:00:00.000Z'), true, 'claude'),
      leaderRow(Date.parse('2026-11-21T12:00:00.000Z'), true, 'claude'),
      leaderRow(Date.parse('2026-11-20T13:00:00.000Z'), true, 'claude'),
      // Below the day bar: two failures on one UTC day never emit.
      leaderRow(Date.parse('2026-11-22T14:00:00.000Z'), true, 'gpt'),
      leaderRow(Date.parse('2026-11-22T15:00:00.000Z'), true, 'gpt'),
    ];
    const ev = foldPlannerPassEvidence(rows);
    expect(ev.state).toBe('known');
    expect(ev.cells.map((c) => c.executor)).toEqual(['claude', 'codex']);
    const codex = ev.cells[1]!;
    expect(codex).toMatchObject({ failures: 3, days: 3, stillFailing: true });
    expect(codex.firstFailureAt).toBe('2026-11-20T08:00:00.000Z');
    expect(codex.lastFailureAt).toBe('2026-11-22T10:00:00.000Z');
    expect(ev.cells.some((c) => c.executor === 'gpt')).toBe(false);
  });

  it('marks a recovered executor when a newer pass postdates the last failure', () => {
    const ev = foldPlannerPassEvidence([
      ...FAILURE_MS.map((ms) => leaderRow(ms, true, 'codex')),
      leaderRow(Date.parse('2026-11-22T18:00:00.000Z'), false, 'codex'),
      leaderRow(Date.parse('2026-11-23T08:00:00.000Z'), false, 'codex'),
    ]);
    const cell = ev.cells[0]!;
    expect(cell.stillFailing).toBe(false);
    expect(cell.passes).toBe(2);
    expect(cell.lastPassAt).toBe('2026-11-23T08:00:00.000Z');
    // Order-independent: the same rows shuffled still recover.
    const shuffled = foldPlannerPassEvidence([
      leaderRow(Date.parse('2026-11-23T08:00:00.000Z'), false, 'codex'),
      leaderRow(Date.parse('2026-11-22T18:00:00.000Z'), false, 'codex'),
      ...[...FAILURE_MS].reverse().map((ms) => leaderRow(ms, true, 'codex')),
    ]);
    expect(shuffled.cells[0]!.stillFailing).toBe(false);
  });

  it('keeps a same-instant pass/failure tie reading as failing', () => {
    const tie = Date.parse('2026-11-22T10:00:00.000Z');
    const ev = foldPlannerPassEvidence([
      ...FAILURE_MS.map((ms) => leaderRow(ms, true, 'codex')),
      leaderRow(tie, false, 'codex'),
    ]);
    expect(ev.cells[0]!.stillFailing).toBe(true);
  });
});

describe('plannerPassBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'planner-pass-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  interface Fixture { events?: string[]; rootEvents?: string[] }

  /** A runs dir carrying whichever dispatch-events files the fixture names. */
  async function runsDir(name: string, files: Fixture): Promise<string> {
    const dir = join(home, name);
    await mkdir(dir, { recursive: true });
    if (files.events !== undefined) {
      await mkdir(join(dir, 'queue'), { recursive: true });
      await writeFile(join(dir, 'queue', 'dispatch-events.log'), files.events.join('\n') + '\n');
    }
    if (files.rootEvents !== undefined) {
      await writeFile(join(dir, 'dispatch-events.log'), files.rootEvents.join('\n') + '\n');
    }
    return dir;
  }

  it('emits one item per recurring-failure executor with honest evidence', async () => {
    const dir = await runsDir('runs-fail', { events: failureEvents() });
    const items = await plannerPassBacklogItems({ repo: REPO, runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ id: 'planner-pass-fail-codex', area: 'fleet-planner', priority: 3, repo: REPO });
    expect(item.title).toContain('codex');
    expect(item.prompt).toContain('3 failed planner passes');
    expect(item.prompt).toContain('3 UTC days');
    expect(item.prompt).toContain('rc=0');
    expect(item.prompt).toContain('ongoing');
    expect(item.prompt).toContain('phm fleet brains');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).not.toContain('lower bound');
  });

  it('emits per-executor items sorted by failures and honours the limit', async () => {
    const events = [
      ...failureEvents('claude'),
      ...FAILURE_MS.map((ms) => eventLine(ms, 'codex rc=2')),
      eventLine(Date.parse('2026-11-21T15:00:00.000Z'), 'codex rc=3'),
    ];
    const dir = await runsDir('runs-two', { events });
    const items = await plannerPassBacklogItems({ repo: REPO, runsDir: dir, now: new Date(NOW_MS) });
    expect(items.map((i) => i.id)).toEqual(['planner-pass-fail-codex', 'planner-pass-fail-claude']);
    const limited = await plannerPassBacklogItems({ repo: REPO, runsDir: dir, now: new Date(NOW_MS), limit: 1 });
    expect(limited).toHaveLength(1);
    expect(limited[0]!.id).toBe('planner-pass-fail-codex');
    expect(items.length).toBeLessThanOrEqual(PLANNER_PASS_BACKLOG_MAX_ITEMS);
  });

  it('says recovered when a newer pass postdates the last failure', async () => {
    const events = [
      ...FAILURE_MS.map((ms) => eventLine(ms, 'codex rc=1')),
      eventLine(Date.parse('2026-11-22T20:00:00.000Z'), 'codex ok'),
      eventLine(Date.parse('2026-11-23T09:00:00.000Z'), 'codex ok'),
    ];
    const dir = await runsDir('runs-recovered', { events });
    const items = await plannerPassBacklogItems({ repo: REPO, runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('recovered');
    expect(items[0]!.prompt).not.toContain('ongoing');
    // Stable ids: a refresh re-derives the same item.
    const second = await plannerPassBacklogItems({ repo: REPO, runsDir: dir, now: new Date(NOW_MS) });
    expect(second.map((i) => i.id)).toEqual(items.map((i) => i.id));
  });

  it('emits nothing for missing evidence, non-fleet repos, or below-bar recurrence', async () => {
    expect(await plannerPassBacklogItems({ repo: REPO, runsDir: join(home, 'nope'), now: new Date(NOW_MS) })).toEqual([]);
    const dir = await runsDir('runs-fail', { events: failureEvents() });
    expect(await plannerPassBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dir, now: new Date(NOW_MS) })).toEqual([]);
    expect(await plannerPassBacklogItems({ repo: 'someone/else', runsDir: dir, now: new Date(NOW_MS) })).toEqual([]);

    // Two failures on one UTC day never reach the day bar.
    const sameDay = await runsDir('runs-sameday', {
      events: [
        eventLine(Date.parse('2026-11-22T08:00:00.000Z'), 'codex rc=1'),
        eventLine(Date.parse('2026-11-22T09:00:00.000Z'), 'codex rc=1'),
        eventLine(Date.parse('2026-11-22T10:00:00.000Z'), 'codex rc=1'),
      ],
    });
    expect(await plannerPassBacklogItems({ repo: REPO, runsDir: sameDay, now: new Date(NOW_MS) })).toEqual([]);

    // Three failures across two days but all older than the window.
    const stale = await runsDir('runs-stale', {
      events: [
        eventLine(Date.parse('2026-11-01T08:00:00.000Z'), 'codex rc=1'),
        eventLine(Date.parse('2026-11-02T09:00:00.000Z'), 'codex rc=1'),
        eventLine(Date.parse('2026-11-03T10:00:00.000Z'), 'codex rc=1'),
      ],
    });
    expect(await plannerPassBacklogItems({ repo: REPO, runsDir: stale, now: new Date(NOW_MS) })).toEqual([]);

    // Healthy rows only: ok, fixups counters and foreign kinds never fail.
    const healthy = await runsDir('runs-healthy', {
      events: [
        eventLine(Date.parse('2026-11-21T08:00:00.000Z'), 'codex ok'),
        eventLine(Date.parse('2026-11-21T09:00:00.000Z'), 'fixups=4 bets=2'),
        `${localStamp(Date.parse('2026-11-21T10:00:00.000Z'))} OPUS-LEADER rc=1`,
        `${localStamp(Date.parse('2026-11-22T08:00:00.000Z'))} AUTOAUTHOR drafted RQ-1`,
        'garbage line',
      ],
    });
    expect(await plannerPassBacklogItems({ repo: REPO, runsDir: healthy, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('reads the runs-root fallback only when the queue log is absent, and prefers queue when both exist', async () => {
    const queueEvents = [eventLine(FAILURE_MS[0]!, 'codex rc=1')];
    const rootEvents = [
      ...FAILURE_MS.map((ms) => eventLine(ms, 'claude rc=1')),
    ];
    const dir = await runsDir('runs-both', { events: queueEvents, rootEvents });
    // Queue holds one sub-bar failure; root holds a full recurring cell — the
    // first readable candidate wins and the logs are never merged.
    const items = await plannerPassBacklogItems({ repo: REPO, runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toEqual([]);

    const rootOnly = await runsDir('runs-root', { rootEvents });
    const rootItems = await plannerPassBacklogItems({ repo: REPO, runsDir: rootOnly, now: new Date(NOW_MS) });
    expect(rootItems.map((i) => i.id)).toEqual(['planner-pass-fail-claude']);
  });

  it('states truncated tails as lower bounds in the prompt', async () => {
    // Pad the retained tail past a small bound so the fixture truncates: the
    // pad rows sit before the failures, so the tail still holds all three.
    const pad = Array.from({ length: 200 }, (_, i) =>
      eventLine(Date.parse('2026-11-19T00:00:00.000Z') - i * 1000, 'fixups=1'));
    const events = [...pad, ...failureEvents()];
    const dir = await runsDir('runs-trunc', { events });
    const items = await plannerPassBacklogItems({ repo: REPO, runsDir: dir, dispatchEventsLimit: 2048, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bounds');
  });
});

describe('discoverBacklog wiring', () => {
  it('appends planner-pass items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    const home = await mkdtemp(join(tmpdir(), 'planner-pass-discover-'));
    const saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    process.env.HOME = home;
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(join(runs, 'queue'), { recursive: true });
      await writeFile(join(runs, 'queue', 'dispatch-events.log'), failureEvents().join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const passItems = first.items.filter((i) => i.id.startsWith('planner-pass-fail-'));
      expect(passItems).toHaveLength(1);
      expect(passItems[0]!.id).toBe('planner-pass-fail-codex');
      expect(passItems[0]!.area).toBe('fleet-planner');
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(passItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('planner-pass-fail-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('planner-pass-fail-'))).toHaveLength(1);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      vi.useRealTimers();
      await rm(home, { recursive: true, force: true });
    }
  });
});
