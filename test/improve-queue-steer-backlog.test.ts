import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QUEUE_STEER_BACKLOG_MAX_ITEMS,
  foldQueueSteerEvidence,
  parseQueueSteerRows,
  queueSteerBacklogItems,
} from '../src/core/improve/queue-steer-backlog.js';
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

/** One dispatch-events.log line; kind defaults to a steer kind the fold does not own unless named. */
const eventLine = (ms: number, rest: string, kind = 'QUEUE_DROPPED'): string => `${localStamp(ms)} ${kind} ${rest}`;

/** Three steer stamps on three distinct UTC days inside the 7-day window. */
const STEER_MS = [
  Date.parse('2026-11-20T08:00:00.000Z'),
  Date.parse('2026-11-21T09:00:00.000Z'),
  Date.parse('2026-11-22T10:00:00.000Z'),
];

/** The recurring fixture: drops of one jobKind family, one lane pair, one top family, one supersede family — plus foreign and malformed rows. */
function steerEvents(): string[] {
  return [
    // QUEUE_DROPPED: three different cycle-suffixed ids, one jobKind family.
    eventLine(STEER_MS[0]!, 'RQ-DVL-RSI-1001 src=phm-queue by=cli'),
    eventLine(STEER_MS[1]!, 'RQ-DVL-RSI-1002 src=phm-queue by=cli'),
    eventLine(STEER_MS[2]!, 'RQ-DVL-RSI-1003 src=phm-queue by=desktop'),
    // QUEUE_LANE: the same from->to pair three days running.
    eventLine(STEER_MS[0]!, 'RQ-FIXUP-77 claude to codex-local src=phm-queue by=desktop', 'QUEUE_LANE'),
    eventLine(STEER_MS[1]!, 'RQ-FIXUP-78 claude to codex-local src=phm-queue by=desktop', 'QUEUE_LANE'),
    eventLine(STEER_MS[2]!, 'RQ-FIXUP-79 claude to codex-local src=phm-queue by=mobile', 'QUEUE_LANE'),
    // QUEUE_TOP: one jobKind family promoted three days running.
    eventLine(STEER_MS[0]!, 'RQ-PHX-ALPHA-3 src=phm-queue by=mobile', 'QUEUE_TOP'),
    eventLine(STEER_MS[1]!, 'RQ-PHX-ALPHA-4 src=phm-queue by=mobile', 'QUEUE_TOP'),
    eventLine(STEER_MS[2]!, 'RQ-PHX-ALPHA-5 src=phm-queue by=cli', 'QUEUE_TOP'),
    // SUPERSEDED: one repo+family churned across three sweeps.
    eventLine(STEER_MS[0]!, 'RQ-PHX-RECUTCOREC541 by RQ-PHX-RECUTCOREC544 repo=phantom src=phm-queue-supersede', 'SUPERSEDED'),
    eventLine(STEER_MS[1]!, 'RQ-PHX-RECUTCOREC542 by RQ-PHX-RECUTCOREC544 repo=phantom src=phm-queue-supersede', 'SUPERSEDED'),
    eventLine(STEER_MS[2]!, 'RQ-PHX-RECUTCOREC543 by RQ-PHX-RECUTCOREC544 repo=phantom src=phm-queue-supersede', 'SUPERSEDED'),
    // Foreign kinds and malformed lines never fold.
    eventLine(STEER_MS[0]!, 'codex rc=1', 'LEADER'),
    eventLine(STEER_MS[1]!, '{"schema":"queue.autofill.event.v1"}', 'AUTOFILL'),
    eventLine(STEER_MS[2]!, 'run reason=low-supply', 'PLANNER_TICK'),
    'not-a-event-row',
    // Same-kind rows off the pinned grammar: drift, not contract rows.
    eventLine(STEER_MS[0]!, 'RQ-DVL-RSI-1004 src=phm-queue', 'QUEUE_DROPPED'), // missing by=
    eventLine(STEER_MS[1]!, 'RQ-DVL-RSI-1005 src=other-writer by=cli', 'QUEUE_DROPPED'),
    eventLine(STEER_MS[2]!, 'RQ-PHX-RECUTCOREC545 by RQ-PHX-RECUTCOREC546 repo=phantom', 'SUPERSEDED'), // missing src=
  ];
}

describe('parseQueueSteerRows', () => {
  it('parses the four pinned grammars and counts same-kind drift', () => {
    const { rows, drift } = parseQueueSteerRows(steerEvents().join('\n'), NOW_MS, NOW_MS - 168 * 3_600_000);
    expect(rows).toHaveLength(12);
    expect(drift).toHaveLength(3);
    const kinds = rows.map((r) => r.kind).sort();
    expect(kinds).toEqual(['drop', 'drop', 'drop', 'lane', 'lane', 'lane', 'supersede', 'supersede', 'supersede', 'top', 'top', 'top']);
    const lane = rows.find((r) => r.kind === 'lane')!;
    expect(lane).toMatchObject({ fromLane: 'claude', toLane: 'codex-local', by: 'desktop' });
    const sup = rows.find((r) => r.kind === 'supersede')!;
    expect(sup).toMatchObject({ repo: 'phantom', family: 'RQ-PHX-RECUTCORE', newerId: 'RQ-PHX-RECUTCOREC544' });
    // Drift bodies carry the off-contract rest for the prompt.
    expect(drift[0]!.body).toContain('RQ-DVL-RSI-1004');
  });

  it('skips out-of-window, future and malformed-stamp rows entirely', () => {
    const text = [
      eventLine(Date.parse('2026-11-01T08:00:00.000Z'), 'RQ-X-1 src=phm-queue by=cli'), // outside window
      eventLine(Date.parse('2026-11-24T08:00:00.000Z'), 'RQ-X-2 src=phm-queue by=cli'), // future vs NOW_MS
      '2026-13-99 99:99:99 QUEUE_DROPPED RQ-X-3 src=phm-queue by=cli', // bad stamp shape
      eventLine(STEER_MS[0]!, 'RQ-X-4 src=phm-queue by=cli'),
    ].join('\n');
    const { rows, drift } = parseQueueSteerRows(text, NOW_MS, NOW_MS - 168 * 3_600_000);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe('RQ-X-4');
    expect(drift).toHaveLength(0);
  });
});

describe('foldQueueSteerEvidence', () => {
  it('groups rows into per-kind cells and applies the recurrence bars', () => {
    const { rows, drift } = parseQueueSteerRows(steerEvents().join('\n'), NOW_MS, NOW_MS - 168 * 3_600_000);
    const ev = foldQueueSteerEvidence(rows, { drift });
    expect(ev.state).toBe('known');
    expect(ev.steerRows).toBe(12);
    expect(ev.driftRows).toBe(3);
    // Four contract cells plus the drift cell.
    expect(ev.cells.map((c) => c.kind).sort()).toEqual(['drift', 'drop', 'lane', 'supersede', 'top']);
    const drop = ev.cells.find((c) => c.kind === 'drop')!;
    expect(drop).toMatchObject({ rows: 3, days: 3, label: 'RQ-DVL-RSI' });
    expect(drop.firstAt).toBe('2026-11-20T08:00:00.000Z');
    expect(drop.lastAt).toBe('2026-11-22T10:00:00.000Z');
    expect(drop.surfaces).toEqual({ cli: 2, desktop: 1 });
    expect(drop.samples).toContain('RQ-DVL-RSI-1001');
    const lane = ev.cells.find((c) => c.kind === 'lane')!;
    expect(lane.label).toBe('claude -> codex-local');
    const sup = ev.cells.find((c) => c.kind === 'supersede')!;
    expect(sup.label).toBe('RQ-PHX-RECUTCORE in phantom');
    const driftCell = ev.cells.find((c) => c.kind === 'drift')!;
    expect(driftCell.rows).toBe(3);
    expect(driftCell.days).toBe(3);
    expect(driftCell.samples.length).toBeGreaterThan(0);
  });

  it('keeps below-bar cells quiet: one day of drops or two rows never emit', () => {
    const oneDay = [
      ...STEER_MS.slice(0, 1).flatMap((ms) => [
        eventLine(ms, 'RQ-DVL-RSI-1001 src=phm-queue by=cli'),
        eventLine(ms, 'RQ-DVL-RSI-1002 src=phm-queue by=cli'),
        eventLine(ms, 'RQ-DVL-RSI-1003 src=phm-queue by=cli'),
      ]),
    ];
    const twoRows = [
      eventLine(STEER_MS[0]!, 'RQ-DVL-RSI-1001 src=phm-queue by=cli'),
      eventLine(STEER_MS[1]!, 'RQ-DVL-RSI-1002 src=phm-queue by=cli'),
    ];
    for (const events of [oneDay, twoRows]) {
      const { rows, drift } = parseQueueSteerRows(events.join('\n'), NOW_MS, NOW_MS - 168 * 3_600_000);
      const ev = foldQueueSteerEvidence(rows, { drift });
      expect(ev.cells.filter((c) => c.kind === 'drop')).toHaveLength(0);
    }
  });
});

describe('queueSteerBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'queue-steer-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir carrying queue/dispatch-events.log when events are given. */
  async function runsDir(name: string, events?: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'queue'), { recursive: true });
    if (events !== undefined) {
      await writeFile(join(dir, 'queue', 'dispatch-events.log'), events.join('\n') + '\n');
    }
    return dir;
  }

  it('emits one item per recurring cell with honest evidence', async () => {
    const dir = await runsDir('runs-steer', steerEvents());
    const items = await queueSteerBacklogItems({ repo: REPO, runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(5);
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item).toMatchObject({ area: 'router-queue', priority: 3, repo: REPO });
      expect(item.id).toMatch(/^queue-steer-[0-9a-f]{16}$/);
    }
    const drop = items.find((i) => i.title.includes('RQ-DVL-RSI'))!;
    expect(drop.title).toContain('hand-drops');
    expect(drop.prompt).toContain('3 QUEUE_DROPPED rows');
    expect(drop.prompt).toContain('3 UTC days');
    expect(drop.prompt).toContain('cli=2');
    expect(drop.prompt).toContain('RQ-DVL-RSI-1001');
    expect(drop.prompt).toContain('queue/dropped.tsv');
    expect(drop.prompt).toContain('no-change');
    expect(drop.prompt).not.toContain('lower bound');
    const lane = items.find((i) => i.title.includes('claude -> codex-local'))!;
    expect(lane.prompt).toContain('QUEUE_LANE rows moving jobs claude -> codex-local');
    const sup = items.find((i) => i.title.includes('RQ-PHX-RECUTCORE'))!;
    expect(sup.prompt).toContain('SUPERSEDED rows');
    expect(sup.prompt).toContain('queue/superseded.tsv');
    const drift = items.find((i) => i.title.includes('pinned grammar'))!;
    expect(drift.prompt).toContain("outside the writers' pinned grammar");
    expect(drift.prompt).toContain('src=phm-queue');
  });

  it('honours the item limit and keeps ids stable across refreshes', async () => {
    const dir = await runsDir('runs-steer', steerEvents());
    const limited = await queueSteerBacklogItems({ repo: REPO, runsDir: dir, now: new Date(NOW_MS), limit: 2 });
    expect(limited).toHaveLength(2);
    const items = await queueSteerBacklogItems({ repo: REPO, runsDir: dir, now: new Date(NOW_MS) });
    expect(items.length).toBeLessThanOrEqual(QUEUE_STEER_BACKLOG_MAX_ITEMS);
    const second = await queueSteerBacklogItems({ repo: REPO, runsDir: dir, now: new Date(NOW_MS) });
    expect(second.map((i) => i.id)).toEqual(items.map((i) => i.id));
  });

  it('emits nothing for missing evidence, non-fleet repos, or below-bar recurrence', async () => {
    expect(await queueSteerBacklogItems({ repo: REPO, runsDir: join(home, 'nope'), now: new Date(NOW_MS) })).toEqual([]);
    const dir = await runsDir('runs-steer', steerEvents());
    expect(await queueSteerBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dir, now: new Date(NOW_MS) })).toEqual([]);
    expect(await queueSteerBacklogItems({ repo: 'someone/else', runsDir: dir, now: new Date(NOW_MS) })).toEqual([]);

    // Two drops on two days never reach the row bar.
    const twoRows = await runsDir('runs-two', [
      eventLine(STEER_MS[0]!, 'RQ-DVL-RSI-1001 src=phm-queue by=cli'),
      eventLine(STEER_MS[1]!, 'RQ-DVL-RSI-1002 src=phm-queue by=cli'),
    ]);
    expect(await queueSteerBacklogItems({ repo: REPO, runsDir: twoRows, now: new Date(NOW_MS) })).toEqual([]);

    // Three drops on one UTC day never reach the day bar.
    const oneDay = await runsDir('runs-onday', STEER_MS.slice(0, 1).flatMap((ms) => [
      eventLine(ms, 'RQ-DVL-RSI-1001 src=phm-queue by=cli'),
      eventLine(ms, 'RQ-DVL-RSI-1002 src=phm-queue by=cli'),
      eventLine(ms, 'RQ-DVL-RSI-1003 src=phm-queue by=cli'),
    ]));
    expect(await queueSteerBacklogItems({ repo: REPO, runsDir: oneDay, now: new Date(NOW_MS) })).toEqual([]);

    // Recurring rows all older than the window.
    const stale = await runsDir('runs-stale', [
      eventLine(Date.parse('2026-11-01T08:00:00.000Z'), 'RQ-DVL-RSI-1001 src=phm-queue by=cli'),
      eventLine(Date.parse('2026-11-02T09:00:00.000Z'), 'RQ-DVL-RSI-1002 src=phm-queue by=cli'),
      eventLine(Date.parse('2026-11-03T10:00:00.000Z'), 'RQ-DVL-RSI-1003 src=phm-queue by=cli'),
    ]);
    expect(await queueSteerBacklogItems({ repo: REPO, runsDir: stale, now: new Date(NOW_MS) })).toEqual([]);

    // Foreign kinds and healthy queue life never emit.
    const quiet = await runsDir('runs-quiet', [
      eventLine(STEER_MS[0]!, 'codex ok', 'LEADER'),
      eventLine(STEER_MS[1]!, 'run reason=low-supply', 'PLANNER_TICK'),
      'garbage line',
    ]);
    expect(await queueSteerBacklogItems({ repo: REPO, runsDir: quiet, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('reads only queue/dispatch-events.log — the runs-root file is a different stream', async () => {
    const dir = join(home, 'runs-root-only');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'dispatch-events.log'), steerEvents().join('\n') + '\n');
    // Steer rows on the runs-ROOT file are not this feed's evidence.
    expect(await queueSteerBacklogItems({ repo: REPO, runsDir: dir, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('states truncated tails as lower bounds in the prompt', async () => {
    const pad = Array.from({ length: 200 }, (_, i) =>
      eventLine(Date.parse('2026-11-19T00:00:00.000Z') - i * 1000, 'pad=1', 'PLANNER_TICK'));
    const dir = await runsDir('runs-trunc', [...pad, ...steerEvents()]);
    const items = await queueSteerBacklogItems({ repo: REPO, runsDir: dir, dispatchEventsLimit: 4096, now: new Date(NOW_MS) });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bounds'))).toBe(true);
  });
});

describe('discoverBacklog wiring', () => {
  it('appends queue-steer items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    const home = await mkdtemp(join(tmpdir(), 'queue-steer-discover-'));
    const saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    process.env.HOME = home;
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(join(runs, 'queue'), { recursive: true });
      await writeFile(join(runs, 'queue', 'dispatch-events.log'), steerEvents().join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const steerItems = first.items.filter((i) => i.id.startsWith('queue-steer-'));
      expect(steerItems).toHaveLength(5);
      expect(steerItems.every((i) => i.area === 'router-queue')).toBe(true);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(steerItems)).toBe(5);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('queue-steer-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('queue-steer-'))).toHaveLength(5);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      vi.useRealTimers();
      await rm(home, { recursive: true, force: true });
    }
  });
});
