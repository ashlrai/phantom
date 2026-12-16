import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DAEMON_ACTIVITY_BACKLOG_MAX_ITEMS,
  DAEMON_ACTIVITY_MIN_DAYS,
  DAEMON_ACTIVITY_MIN_EXITS,
  daemonActivityBacklogItems,
  foldDaemonActivityEvidence,
  parseDaemonActivityEntry,
  parseDaemonActivityPartition,
} from '../src/core/improve/daemon-activity-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = await mkdtemp(join(tmpdir(), 'improve-daemon-activity-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(home, { recursive: true, force: true });
});

const D1 = '2026-11-28';
const D2 = '2026-11-29';
const D3 = '2026-11-30';

// Valid instanceIds under the writer's INSTANCE_RE (UUID v4 shape).
const INST_A = '11111111-1111-4111-8111-111111111111';
const INST_B = '22222222-2222-4222-8222-222222222222';
const INST_C = '33333333-3333-4333-8333-333333333333';
const INST_D = '44444444-4444-4444-8444-444444444444';
const INST_E = '55555555-5555-4555-8555-555555555555';
const INST_LIVE = '66666666-6666-4666-8666-666666666666';
const START_REF = 'a'.repeat(64);

const beat = (day: string, hhmm: string, instanceId: string, phase: string, over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schemaVersion: 1,
    observedAt: `${day}T${hhmm}:00.000Z`,
    authority: 'none',
    instanceId,
    pid: 20838,
    processStartRef: START_REF,
    daemonStartedAt: `${day}T00:00:00.000Z`,
    phase,
    activeChildren: phase === 'post-tick' ? 1 : null,
    ...over,
  });

/**
 * One unclean exit: an instance heartbeats then is superseded by the
 * next instance's 'starting' row — its last phase is whatever it died on.
 */
const uncleanRun = (day: string, hhmm: string, instanceId: string, lastPhase = 'tick'): string[] => [
  beat(day, hhmm, instanceId, 'starting'),
  beat(day, hhmm, instanceId, 'tick'),
  beat(day, hhmm, instanceId, lastPhase),
];

/** A clean run: heartbeats then a 'stopping' row — the loop cleanup ran. */
const cleanRun = (day: string, hhmm: string, instanceId: string): string[] => [
  beat(day, hhmm, instanceId, 'starting'),
  beat(day, hhmm, instanceId, 'tick'),
  beat(day, hhmm, instanceId, 'stopping'),
];

/** The possibly-live tail every fixture needs: the newest heartbeat's owner is never counted. */
const liveTail = (day: string, hhmm: string): string[] => [
  beat(day, hhmm, INST_LIVE, 'starting'),
  beat(day, hhmm, INST_LIVE, 'tick'),
];

const activityDirFor = async (name: string, files: Record<string, readonly string[]>): Promise<string> => {
  const dir = join(home, name);
  await mkdir(dir, { recursive: true });
  for (const [file, lines] of Object.entries(files)) {
    await writeFile(join(dir, file), lines.length === 0 ? '' : lines.join('\n') + '\n');
  }
  return dir;
};

describe('parseDaemonActivityEntry / parseDaemonActivityPartition', () => {
  it('accepts the writer contract and rejects off-contract rows', () => {
    const parsed = parseDaemonActivityEntry(JSON.parse(beat(D1, '08:00', INST_A, 'tick')));
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({ instanceId: INST_A, phase: 'tick', utcDay: D1 });

    const postTick = parseDaemonActivityEntry(JSON.parse(beat(D1, '08:00', INST_A, 'post-tick')));
    expect(postTick).not.toBeNull();
    expect(postTick!.phase).toBe('post-tick');

    const bare = JSON.parse(beat(D1, '08:00', INST_A, 'idle', { activeChildren: null, processStartRef: null }));
    expect(parseDaemonActivityEntry(bare)).not.toBeNull();

    for (const bad of [
      null, 'x', [],
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'tick')), schemaVersion: 2 },
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'tick')), authority: 'full' },
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'tick')), observedAt: 'not-a-date' },
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'tick')), observedAt: '2026-11-28T08:00:00Z' }, // not canonical (no millis)
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'tick')), daemonStartedAt: '2026-11-29T00:00:00.000Z' }, // after observedAt
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'tick')), instanceId: 'not-a-uuid' },
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'tick')), pid: 0 },
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'tick')), pid: 1.5 },
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'tick')), processStartRef: 'xyz' },
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'tick')), phase: 'sleeping' },
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'tick')), activeChildren: 2 }, // children only on post-tick
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'post-tick')), activeChildren: 65 },
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'post-tick')), activeChildren: -1 },
      { ...JSON.parse(beat(D1, '08:00', INST_A, 'post-tick')), activeChildren: 1.5 },
      (() => { const v = JSON.parse(beat(D1, '08:00', INST_A, 'tick')); delete v['pid']; return v; })(), // missing key
      (() => { const v = JSON.parse(beat(D1, '08:00', INST_A, 'tick')); v['extra'] = 1; return v; })(), // extra key
    ]) {
      expect(parseDaemonActivityEntry(bad)).toBeNull();
    }
  });

  it('counts malformed and off-contract lines without guessing', () => {
    const text = [
      beat(D1, '08:00', INST_A, 'tick'),
      'not json',
      '{"schemaVersion":2}',
      '',
      beat(D1, '08:01', INST_A, 'idle'),
    ].join('\n') + '\n';
    const parsed = parseDaemonActivityPartition(text);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.invalidRows).toBe(2);
  });
});

describe('foldDaemonActivityEvidence', () => {
  it('counts only proven unclean exits and never the possibly-live instance', () => {
    // U_A dies mid-tick on D1, U_B dies during startup on D2, U_C dies
    // while idle on D3; LIVE owns the newest heartbeat and is not counted.
    const rows = [
      ...uncleanRun(D1, '08:00', INST_A, 'tick'),
      ...uncleanRun(D2, '09:00', INST_B, 'starting'),
      ...uncleanRun(D3, '10:00', INST_C, 'idle'),
      ...liveTail(D3, '11:00'),
    ].map((line) => JSON.parse(line) as Record<string, unknown>)
      .map((v) => parseDaemonActivityEntry(v)!)
      .filter((r) => r !== null);
    const { cell, inWindow, outsideWindow } = foldDaemonActivityEvidence(rows, { nowMs: NOW_MS });
    expect(inWindow).toBe(rows.length);
    expect(outsideWindow).toBe(0);
    expect(cell).not.toBeNull();
    expect(cell!.exits).toBe(3);
    expect(cell!.days.size).toBe(3);
    expect(cell!.cleanExits).toBe(0);
    expect(cell!.instances).toBe(4);
    expect(cell!.phaseCounts.get('tick')).toBe(1);
    expect(cell!.phaseCounts.get('starting')).toBe(1);
    expect(cell!.phaseCounts.get('idle')).toBe(1);
    expect(cell!.recent).toHaveLength(3);
    expect(cell!.recent[0]).toMatchObject({ phase: 'tick', instanceId: INST_A });
    // Uptime is recorded evidence: first beat to last beat of the run.
    expect(cell!.recent[0]!.uptimeMs).toBe(0);
  });

  it('never counts a clean stopping exit or a lone crashed instance', () => {
    // A clean run plus the live tail: no unclean exits at all.
    const clean = [
      ...cleanRun(D1, '08:00', INST_A),
      ...cleanRun(D2, '09:00', INST_B),
      ...cleanRun(D3, '10:00', INST_C),
      ...liveTail(D3, '11:00'),
    ].map((line) => parseDaemonActivityEntry(JSON.parse(line))!);
    const cleanFold = foldDaemonActivityEvidence(clean, { nowMs: NOW_MS });
    expect(cleanFold.cell).toBeNull();

    // One crashed instance with NO successor: it owns the newest
    // heartbeat, so the journal cannot prove it ended — unknown stays unknown.
    const lone = uncleanRun(D3, '10:00', INST_A, 'tick')
      .map((line) => parseDaemonActivityEntry(JSON.parse(line))!);
    expect(foldDaemonActivityEvidence(lone, { nowMs: NOW_MS }).cell).toBeNull();
  });

  it('stays below the recurring bars and respects the window', () => {
    // Two unclean exits across two days — under MIN_EXITS.
    const two = [
      ...uncleanRun(D1, '08:00', INST_A, 'tick'),
      ...uncleanRun(D2, '09:00', INST_B, 'tick'),
      ...liveTail(D3, '10:00'),
    ].map((line) => parseDaemonActivityEntry(JSON.parse(line))!);
    expect(foldDaemonActivityEvidence(two, { nowMs: NOW_MS }).cell).toBeNull();

    // Three exits on ONE day — under MIN_DAYS (a one-day burst is a deploy retry, not a pattern).
    const oneDay = [
      ...uncleanRun(D3, '08:00', INST_A, 'tick'),
      ...uncleanRun(D3, '09:00', INST_B, 'tick'),
      ...uncleanRun(D3, '10:00', INST_C, 'tick'),
      ...liveTail(D3, '11:00'),
    ].map((line) => parseDaemonActivityEntry(JSON.parse(line))!);
    expect(foldDaemonActivityEvidence(oneDay, { nowMs: NOW_MS }).cell).toBeNull();

    // Rows outside the 7-day window never count.
    const stale = [
      ...uncleanRun('2026-11-20', '08:00', INST_A, 'tick'),
      ...uncleanRun('2026-11-21', '09:00', INST_B, 'tick'),
      ...uncleanRun('2026-11-22', '10:00', INST_C, 'tick'),
      ...liveTail(D3, '11:00'),
    ].map((line) => parseDaemonActivityEntry(JSON.parse(line))!);
    const staleFold = foldDaemonActivityEvidence(stale, { nowMs: NOW_MS });
    expect(staleFold.cell).toBeNull();
    expect(staleFold.outsideWindow).toBe(9);
    expect(DAEMON_ACTIVITY_MIN_EXITS).toBe(3);
    expect(DAEMON_ACTIVITY_MIN_DAYS).toBe(2);
  });

  it('merges an instance span across day partitions and books the exit on its last heartbeat day', () => {
    // INST_B starts on D2 and its last heartbeat lands on D3 — the exit
    // books on D3, the day its heartbeats actually stopped, not D2.
    const rows = [
      ...uncleanRun(D1, '08:00', INST_A, 'tick'),
      ...uncleanRun(D2, '23:50', INST_B, 'tick'),
      beat(D3, '00:10', INST_B, 'tick'),
      ...uncleanRun(D3, '09:00', INST_C, 'tick'),
      ...liveTail(D3, '10:00'),
    ].map((line) => parseDaemonActivityEntry(JSON.parse(line))!);
    const { cell } = foldDaemonActivityEvidence(rows, { nowMs: NOW_MS });
    expect(cell).not.toBeNull();
    expect(cell!.exits).toBe(3);
    expect(cell!.days.has(D3)).toBe(true);
    expect(cell!.days.has(D1)).toBe(true);
    expect(cell!.days.has(D2)).toBe(false);
    const spanning = cell!.recent.find((exit) => exit.instanceId === INST_B);
    expect(spanning).toBeDefined();
    expect(spanning!.atMs).toBe(Date.parse('2026-11-30T00:10:00.000Z'));
  });
});

describe('daemonActivityBacklogItems', () => {
  /** Three unclean exits across three UTC days plus the live tail — past both bars. */
  const recurringFiles = (): Record<string, readonly string[]> => ({
    [`${D1}.jsonl`]: [...uncleanRun(D1, '08:00', INST_A, 'tick'), ...cleanRun(D1, '20:00', INST_B)],
    [`${D2}.jsonl`]: [...uncleanRun(D2, '09:00', INST_C, 'starting'), ...cleanRun(D2, '21:00', INST_D)],
    [`${D3}.jsonl`]: [...uncleanRun(D3, '10:00', INST_E, 'idle'), ...liveTail(D3, '11:00')],
  });

  it('emits one item at the recurring bars with recorded evidence', async () => {
    const dir = await activityDirFor('act-recurring', recurringFiles());
    const items = await daemonActivityBacklogItems({ repo: 'ashlrai/phantom', activityDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id.startsWith('daemon-activity-')).toBe(true);
    expect(item.id.length).toBeLessThanOrEqual(120);
    expect(item.priority).toBe(3);
    expect(item.area).toBe('daemon-activity');
    expect(item.repo).toBe('ashlrai/phantom');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('3 unclean exits across 3 distinct UTC days');
    expect(item.prompt).toContain('daemon-activity');
    expect(item.prompt).toContain('writeDaemonActivity');
    expect(item.prompt).toContain('stopping');
    expect(item.prompt).toContain('tick×1');
    expect(item.prompt).toContain('starting×1');
    expect(item.prompt).toContain('idle×1');
    expect(item.prompt).toContain('2 ended cleanly');
    expect(item.prompt).toContain('no-change');
    expect(item.title.length).toBeLessThanOrEqual(200);
  });

  it('emits nothing below the bars, on missing dirs, or for another repository', async () => {
    // Two unclean exits — under the units bar.
    const few = await activityDirFor('act-few', {
      [`${D1}.jsonl`]: [...uncleanRun(D1, '08:00', INST_A, 'tick'), ...cleanRun(D1, '20:00', INST_B)],
      [`${D2}.jsonl`]: [...uncleanRun(D2, '09:00', INST_C, 'tick'), ...liveTail(D2, '10:00')],
    });
    expect(await daemonActivityBacklogItems({ repo: 'ashlrai/phantom', activityDir: few, now: new Date(NOW_MS) })).toEqual([]);

    // Three unclean exits on one UTC day — under the days bar.
    const oneDay = await activityDirFor('act-oneday', {
      [`${D3}.jsonl`]: [
        ...uncleanRun(D3, '08:00', INST_A, 'tick'),
        ...uncleanRun(D3, '09:00', INST_B, 'tick'),
        ...uncleanRun(D3, '10:00', INST_C, 'tick'),
        ...liveTail(D3, '11:00'),
      ],
    });
    expect(await daemonActivityBacklogItems({ repo: 'ashlrai/phantom', activityDir: oneDay, now: new Date(NOW_MS) })).toEqual([]);

    // Missing dir, empty dir, and a file where the dir should be.
    expect(await daemonActivityBacklogItems({ repo: 'ashlrai/phantom', activityDir: join(home, 'no-such'), now: new Date(NOW_MS) })).toEqual([]);
    const empty = await activityDirFor('act-empty', {});
    expect(await daemonActivityBacklogItems({ repo: 'ashlrai/phantom', activityDir: empty, now: new Date(NOW_MS) })).toEqual([]);
    const file = join(home, 'act-file');
    await writeFile(file, 'x');
    expect(await daemonActivityBacklogItems({ repo: 'ashlrai/phantom', activityDir: file, now: new Date(NOW_MS) })).toEqual([]);

    // Garbage partitions are not evidence.
    const junk = await activityDirFor('act-junk', {
      [`${D1}.jsonl`]: ['not json', '{"schemaVersion":2}', ''],
      [`${D2}.jsonl`]: ['also not json'],
    });
    expect(await daemonActivityBacklogItems({ repo: 'ashlrai/phantom', activityDir: junk, now: new Date(NOW_MS) })).toEqual([]);

    // Non-partition names are never read.
    const stray = await activityDirFor('act-stray', {
      'notes.txt': ['x'],
      '2026-13-99.jsonl': ['x'],
      ...recurringFiles(),
    });
    const strayItems = await daemonActivityBacklogItems({ repo: 'ashlrai/phantom', activityDir: stray, now: new Date(NOW_MS) });
    expect(strayItems).toHaveLength(1);

    // Another repository never inherits this install's daemon evidence.
    const dir = await activityDirFor('act-repo', recurringFiles());
    expect(await daemonActivityBacklogItems({ repo: 'ashlrai/other', activityDir: dir, now: new Date(NOW_MS) })).toEqual([]);
    expect(await daemonActivityBacklogItems({ repo: 'AshlrAI/Phantom', activityDir: dir, now: new Date(NOW_MS) })).toHaveLength(1);
  });

  it('resolves <state home>/daemon-activity by default and honours ASHLR_HOME', async () => {
    // Default resolution: <home>/.ashlr/daemon-activity under the relocated HOME.
    const def = join(home, '.ashlr', 'daemon-activity');
    await mkdir(def, { recursive: true });
    for (const [name, lines] of Object.entries(recurringFiles())) {
      await writeFile(join(def, name), lines.join('\n') + '\n');
    }
    const viaHome = await daemonActivityBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, now: new Date(NOW_MS) });
    expect(viaHome).toHaveLength(1);

    // $ASHLR_HOME (absolute) wins over the home default.
    const alt = join(home, 'alt-ashlr', 'daemon-activity');
    await mkdir(alt, { recursive: true });
    for (const [name, lines] of Object.entries(recurringFiles())) {
      await writeFile(join(alt, name), lines.join('\n') + '\n');
    }
    process.env.ASHLR_HOME = join(home, 'alt-ashlr');
    const viaEnv = await daemonActivityBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW_MS) });
    expect(viaEnv).toHaveLength(1);
  });

  it('states truncated partition tails as lower bounds and counts malformed lines', async () => {
    // A partition past the 3 MiB tail bound keeps only its newest rows;
    // the dropped prefix makes every count a lower bound.
    const filler: string[] = [];
    for (let i = 0; i < 12000; i += 1) {
      filler.push(beat(D3, '00:00', INST_LIVE, i % 2 === 0 ? 'tick' : 'idle', { observedAt: `2026-11-30T${String(Math.floor(i / 500) % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z` }));
    }
    const dir = await activityDirFor('act-big', {
      [`${D1}.jsonl`]: [...uncleanRun(D1, '08:00', INST_A, 'tick'), ...cleanRun(D1, '20:00', INST_B)],
      [`${D2}.jsonl`]: [...uncleanRun(D2, '09:00', INST_C, 'starting'), 'not json', ...cleanRun(D2, '21:00', INST_D)],
      // The third unclean exit's rows sit at the file tail so the bounded
      // read retains them; the filler is the possibly-live instance.
      [`${D3}.jsonl`]: [...filler, ...uncleanRun(D3, '10:00', INST_E, 'idle')],
    });
    const items = await daemonActivityBacklogItems({ repo: 'ashlrai/phantom', activityDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
    expect(items[0]!.prompt).toContain('malformed or off-contract');
  }, 30_000);

  it('derives a stable id across calls', async () => {
    const dir = await activityDirFor('act-stable', recurringFiles());
    const opts = { repo: 'ashlrai/phantom', activityDir: dir, now: new Date(NOW_MS) };
    const first = await daemonActivityBacklogItems(opts);
    const second = await daemonActivityBacklogItems(opts);
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(DAEMON_ACTIVITY_BACKLOG_MAX_ITEMS).toBeGreaterThanOrEqual(1);
  });

  it('appends daemon-activity items through discovery and dedupes on refresh', async () => {
    // discoverBacklog anchors the evidence window on the wall clock, so
    // the fixtures use days relative to real now — three distinct UTC
    // days inside the window, like the fixed-date fixtures above.
    const dayAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
    const iso = (days: number, hhmm: string): string => {
      if (days > 0) return `${dayAgo(days)}T${hhmm}:00.000Z`;
      // Today's rows must never be dated after the wall clock: the fold drops
      // rows more than a minute in the future, so a fixed 08:00/09:00 UTC made
      // this test fail whenever it ran before 08:00 UTC. Keep them inside
      // [today 00:00 UTC, now].
      const now = Date.now();
      const todayStart = Date.parse(`${dayAgo(0)}T00:00:00.000Z`);
      const minute = Number(hhmm.slice(3, 5));
      return new Date(Math.max(todayStart, now - (2 - minute) * 1000)).toISOString();
    };
    const line = (days: number, hhmm: string, instanceId: string, phase: string): string =>
      JSON.stringify({
        schemaVersion: 1, observedAt: iso(days, hhmm), authority: 'none', instanceId,
        pid: 20838, processStartRef: null, daemonStartedAt: `${dayAgo(days)}T00:00:00.000Z`,
        phase, activeChildren: phase === 'post-tick' ? 0 : null,
      });
    const act = join(home, '.ashlr', 'daemon-activity');
    await mkdir(act, { recursive: true });
    const files: Record<string, string[]> = {};
    const put = (days: number, instanceId: string, phases: string[], hhmmBase: number): void => {
      const name = `${dayAgo(days)}.jsonl`;
      files[name] = files[name] ?? [];
      phases.forEach((phase, i) => files[name]!.push(line(days, `${String(hhmmBase).padStart(2, '0')}:${String(i).padStart(2, '0')}`, instanceId, phase)));
    };
    // Three unclean exits on three days; each successor's later rows prove the prior ended.
    put(3, INST_A, ['starting', 'tick'], 8);
    put(2, INST_C, ['starting', 'idle'], 8);
    put(1, INST_E, ['starting', 'post-tick'], 8);
    put(0, INST_LIVE, ['starting', 'tick'], 8);
    for (const [name, lines] of Object.entries(files)) {
      await writeFile(join(act, name), lines.join('\n') + '\n');
    }
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const items = first.items.filter((i) => i.id.startsWith('daemon-activity-'));
    expect(items).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(items)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('daemon-activity-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('daemon-activity-'))).toHaveLength(1);
  });
});
