import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CRUISE_ACTIONS_MAX_ITEMS,
  CRUISE_ACTIONS_MIN_ACTIONS,
  CRUISE_ACTIONS_MIN_DAYS,
  cruiseActionsBacklogItems,
  foldCruiseActions,
  parseCruiseActions,
  type CruiseActionSample,
} from '../src/core/improve/cruise-actions-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW = Date.parse('2026-11-27T12:00:00.000Z');
const CUTOFF = NOW - 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

type ActionSpec = {
  job?: string;
  pgid?: number;
  pid?: number;
  ppid?: number;
};
/** The runner's record shape: epoch-seconds float ts, spaced json.dumps separators. */
const killRow = (event: string, tsSec: number, spec: ActionSpec = {}, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    event,
    job: spec.job ?? 'RQ-DVL-RSI-1',
    pgid: spec.pgid ?? 777,
    ts: tsSec,
    ...extra,
  });
const zombieRow = (tsSec: number, spec: ActionSpec = {}, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    event: 'zombie_sigchld',
    ppid: spec.ppid ?? 555,
    pid: spec.pid ?? 556,
    ts: tsSec,
    ...extra,
  });
const sample = (atMs: number, event: CruiseActionSample['event'], extra: Partial<CruiseActionSample> = {}): CruiseActionSample => ({
  atMs,
  event,
  job: null,
  pgid: null,
  pid: null,
  ppid: null,
  ...extra,
});

describe('parseCruiseActions', () => {
  it('keeps valid rows and validates the producer contract', () => {
    const sec = (ms: number): number => ms / 1000;
    const rows = [
      killRow('rss_kill_term', sec(NOW - 60 * 60 * 1000), { job: 'RQ-AAA-1', pgid: 101 }),
      killRow('rss_kill_kill', sec(NOW - 2 * 60 * 60 * 1000), { job: 'RQ-BBB-2', pgid: 102 }),
      killRow('rss_kill_eperm', sec(NOW - 3 * 60 * 60 * 1000), { job: 'RQ-CCC-3', pgid: 103 }),
      zombieRow(sec(NOW - 4 * 60 * 60 * 1000), { ppid: 201, pid: 202 }),
      // foreign event names never count
      killRow('rss_kill_other', sec(NOW - 5 * 60 * 60 * 1000)),
      JSON.stringify({ event: 'zombie_reap', ppid: 1, pid: 2, ts: sec(NOW - 6 * 60 * 60 * 1000) }),
      // rss_kill_* rows need the JID-shaped job id
      killRow('rss_kill_term', sec(NOW - 7 * 60 * 60 * 1000), { job: '' }),
      killRow('rss_kill_term', sec(NOW - 8 * 60 * 60 * 1000), { job: 'bad job!' }),
      killRow('rss_kill_term', sec(NOW - 9 * 60 * 60 * 1000), { job: 'x'.repeat(200) }),
      JSON.stringify({ event: 'rss_kill_term', pgid: 9, ts: sec(NOW - 10 * 60 * 60 * 1000) }),
      // zombie rows need a sane pid
      zombieRow(sec(NOW - 11 * 60 * 60 * 1000), { pid: 0 }),
      zombieRow(sec(NOW - 12 * 60 * 60 * 1000), { pid: -4 }),
      JSON.stringify({ event: 'zombie_sigchld', ppid: 5, ts: sec(NOW - 13 * 60 * 60 * 1000) }),
      // timestamp dialects that are not epoch seconds
      JSON.stringify({ event: 'rss_kill_term', job: 'RQ-X', ts: '2026-11-27T10:00:00.000Z' }),
      JSON.stringify({ event: 'rss_kill_term', job: 'RQ-X', ts: -5 }),
      JSON.stringify({ event: 'rss_kill_term', job: 'RQ-X', ts: 'not-a-number' }),
      // outside window / beyond future skew
      killRow('rss_kill_term', sec(NOW - 8 * 24 * 60 * 60 * 1000)),
      killRow('rss_kill_term', sec(NOW + 10 * 60 * 1000)),
      'not json at all',
      '',
    ].join('\n');
    const samples = parseCruiseActions(rows, CUTOFF, NOW);
    expect(samples).toHaveLength(4);
    expect(samples[0]).toMatchObject({ event: 'rss_kill_term', job: 'RQ-AAA-1', pgid: 101 });
    expect(samples[1]).toMatchObject({ event: 'rss_kill_kill', job: 'RQ-BBB-2', pgid: 102 });
    expect(samples[2]).toMatchObject({ event: 'rss_kill_eperm', job: 'RQ-CCC-3', pgid: 103 });
    expect(samples[3]).toMatchObject({ event: 'zombie_sigchld', ppid: 201, pid: 202, job: null });
    expect(samples[0]!.atMs).toBe(NOW - 60 * 60 * 1000);
  });

  it('tolerates a five-minute future skew and rejects beyond it', () => {
    const sec = (ms: number): number => ms / 1000;
    const rows = [killRow('rss_kill_term', sec(NOW + 3 * 60 * 1000)), killRow('rss_kill_term', sec(NOW + 6 * 60 * 1000))].join('\n');
    const samples = parseCruiseActions(rows, CUTOFF, NOW);
    expect(samples).toHaveLength(1);
    expect(samples[0]!.atMs).toBe(NOW + 3 * 60 * 1000);
  });

  it('accepts compact separators and degrades malformed evidence fields honestly', () => {
    const sec = (ms: number): number => ms / 1000;
    const rows = [
      // compact json.dumps separators=(',',':') dialect parses identically
      '{"event":"rss_kill_term","job":"RQ-COMPACT","pgid":42,"ts":' + sec(NOW - 60 * 1000) + '}',
      // missing pgid stays null but the action still counts; bad pgid likewise
      JSON.stringify({ event: 'rss_kill_kill', job: 'RQ-NOPGID', ts: sec(NOW - 120 * 1000) }),
      JSON.stringify({ event: 'rss_kill_kill', job: 'RQ-BADPGID', pgid: 'x', ts: sec(NOW - 180 * 1000) }),
      // zombie row without ppid still counts via the zombie pid entity
      JSON.stringify({ event: 'zombie_sigchld', pid: 909, ts: sec(NOW - 240 * 1000) }),
    ].join('\n');
    const samples = parseCruiseActions(rows, CUTOFF, NOW);
    expect(samples).toHaveLength(4);
    expect(samples[0]).toMatchObject({ event: 'rss_kill_term', job: 'RQ-COMPACT', pgid: 42 });
    expect(samples[1]).toMatchObject({ event: 'rss_kill_kill', job: 'RQ-NOPGID', pgid: null });
    expect(samples[2]).toMatchObject({ event: 'rss_kill_kill', job: 'RQ-BADPGID', pgid: null });
    expect(samples[3]).toMatchObject({ event: 'zombie_sigchld', pid: 909, ppid: null });
  });
});

describe('foldCruiseActions', () => {
  it('groups by event kind and aggregates jobs, entities and day spread', () => {
    const T0 = Date.parse('2026-11-27T08:00:00.000Z');
    const cells = foldCruiseActions([
      sample(T0, 'rss_kill_term', { job: 'RQ-A', pgid: 1 }),
      sample(T0 + 60_000, 'rss_kill_term', { job: 'RQ-A', pgid: 1 }),
      sample(T0 + 120_000, 'rss_kill_term', { job: 'RQ-B', pgid: 2 }),
      sample(T0 - DAY_MS, 'zombie_sigchld', { ppid: 10, pid: 11 }),
      sample(T0 - DAY_MS, 'zombie_sigchld', { ppid: 10, pid: 12 }),
      sample(T0 - 2 * DAY_MS, 'zombie_sigchld', { ppid: 20, pid: 21 }),
    ]);
    expect(cells.map((c) => [c.event, c.actions, c.days, c.entities])).toEqual([
      ['rss_kill_term', 3, 1, 2],
      ['zombie_sigchld', 3, 2, 2],
    ]);
    const term = cells[0]!;
    expect(term.topJobs).toEqual([{ job: 'RQ-A', count: 2 }, { job: 'RQ-B', count: 1 }]);
    expect(term.firstSeen).toBe(new Date(T0).toISOString());
    expect(term.lastSeen).toBe(new Date(T0 + 120_000).toISOString());
    expect(term.lowerBound).toBe(false);
    const zombie = cells[1]!;
    expect(zombie.topJobs).toEqual([]);
    // Distinct parents, not distinct zombie pids: two zombies under one parent count once.
    expect(zombie.entities).toBe(2);
  });

  it('marks folded cells as lower bounds when the tail was truncated', () => {
    const cells = foldCruiseActions([sample(Date.now(), 'rss_kill_eperm', { job: 'RQ-X' })], true);
    expect(cells[0]!.lowerBound).toBe(true);
  });
});

describe('cruiseActionsBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  // Anchor to the most recent 12:00 UTC: with Date.now() in the two hours after midnight UTC the
  // 60- and 120-minute samples straddle midnight and the fixture spans three UTC days instead of two.
  const NOW_MS = Math.floor((Date.now() - 12 * 3_600_000) / 86_400_000) * 86_400_000 + 12 * 3_600_000;
  const sec = (msAgo: number): number => (NOW_MS - msAgo * 60_000) / 1000;

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'cruise-actions-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A scratch journal at an explicit path. */
  async function journal(name: string, rows: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'cruise-actions.jsonl');
    await writeFile(path, rows.join('\n') + '\n');
    return path;
  }
  /** Three actions on two UTC days: 60 and 120 min ago share a day; 2000 min ago guarantees a second. */
  const recurring = (make: (tsSec: number, i: number) => string): string[] => [
    make(sec(60), 0), make(sec(120), 1), make(sec(2000), 2),
  ];
  const recurringTerm = (spec: ActionSpec = {}): string[] =>
    recurring((ts, i) => killRow('rss_kill_term', ts, { ...spec, job: spec.job ?? `RQ-JOB-${i}`, pgid: (spec.pgid ?? 700) + i }));
  const recurringKill = (spec: ActionSpec = {}): string[] =>
    recurring((ts, i) => killRow('rss_kill_kill', ts, { ...spec, job: spec.job ?? `RQ-JOB-${i}`, pgid: (spec.pgid ?? 700) + i }));
  const recurringEperm = (spec: ActionSpec = {}): string[] =>
    recurring((ts, i) => killRow('rss_kill_eperm', ts, { ...spec, job: spec.job ?? `RQ-JOB-${i}`, pgid: (spec.pgid ?? 700) + i }));
  const recurringZombie = (spec: ActionSpec = {}): string[] =>
    recurring((ts, i) => zombieRow(ts, { ppid: (spec.ppid ?? 300) + i, pid: (spec.pid ?? 400) + i }));

  it('emits an item for each recurring event-kind cell', async () => {
    const path = await journal('j1', [
      ...recurringTerm({ job: 'RQ-LEAKY-1' }),
      ...recurringKill({ job: 'RQ-STUBBORN-2' }),
      ...recurringEperm({ job: 'RQ-DENIED-3' }),
      ...recurringZombie(),
    ]);
    const items = await cruiseActionsBacklogItems({ repo: 'ashlrai/phantom', journalPath: path, now: new Date(NOW_MS) });
    expect(items).toHaveLength(4);
    expect(new Set(items.map((i) => i.id)).size).toBe(4);
    const byTitle = (needle: string) => items.find((i) => i.title.includes(needle));
    const term = byTitle('terminating over-cap');
    const kill = byTitle('SIGKILL escalation');
    const eperm = byTitle('being denied');
    const zombie = byTitle('zombie children');
    expect(term).toBeDefined();
    expect(kill).toBeDefined();
    expect(eperm).toBeDefined();
    expect(zombie).toBeDefined();
    for (const item of items) {
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'cruise-actions' });
      expect(item!.id).toMatch(/^fleet-cruise-actions-[0-9a-f]{16}$/);
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item!.prompt).toContain('cruise-actions.jsonl');
      expect(item!.prompt).toContain('no-change');
      expect(item!.prompt).toContain('2 distinct UTC day');
    }
    // Job ids are quoted bounded; pgids and pids are counted, never listed.
    expect(term!.prompt).toContain('RQ-LEAKY-1');
    expect(kill!.prompt).toContain('RQ-STUBBORN-2');
    expect(eperm!.prompt).toContain('RQ-DENIED-3');
    expect(term!.prompt).toContain('3 rss_kill_term record');
    expect(kill!.prompt).toContain('3 rss_kill_kill record');
    expect(eperm!.prompt).toContain('PermissionError');
    expect(zombie!.prompt).toContain('3 zombie_sigchld record');
    expect(zombie!.prompt).not.toContain('pid 400');
    expect(term!.prompt).not.toContain('pgid 700');
  });

  it('emits nothing below the recurring bars of actions and days', async () => {
    // Two actions only — under the action bar even across two days.
    const thin = await journal('j2a', [
      killRow('rss_kill_term', sec(60), { job: 'RQ-A' }),
      killRow('rss_kill_term', sec(2000), { job: 'RQ-A' }),
    ]);
    expect(await cruiseActionsBacklogItems({ repo: 'ashlrai/phantom', journalPath: thin, now: new Date(NOW_MS) })).toEqual([]);
    // Three actions all inside one UTC day — under the day bar. Fixed timestamps guarantee one day.
    const fixedNow = Date.parse('2026-11-23T12:00:00.000Z');
    const sameDay = await journal('j2b', [
      killRow('rss_kill_term', (fixedNow - 3 * 60 * 60 * 1000) / 1000, { job: 'RQ-A' }),
      killRow('rss_kill_term', (fixedNow - 5 * 60 * 60 * 1000) / 1000, { job: 'RQ-B' }),
      killRow('rss_kill_term', (fixedNow - 7 * 60 * 60 * 1000) / 1000, { job: 'RQ-C' }),
    ]);
    expect(await cruiseActionsBacklogItems({ repo: 'ashlrai/phantom', journalPath: sameDay, now: new Date(fixedNow) })).toEqual([]);
    // Foreign events only — never evidence.
    const other = await journal('j2c', recurringTerm().map((r) => r.replace('rss_kill_term', 'rss_kill_other')));
    expect(await cruiseActionsBacklogItems({ repo: 'ashlrai/phantom', journalPath: other, now: new Date(NOW_MS) })).toEqual([]);
    expect(CRUISE_ACTIONS_MIN_ACTIONS).toBe(3);
    expect(CRUISE_ACTIONS_MIN_DAYS).toBe(2);
  });

  it('emits nothing for a missing journal or another repository', async () => {
    expect(await cruiseActionsBacklogItems({ repo: 'ashlrai/phantom', journalPath: join(home, 'no-such.jsonl'), now: new Date(NOW_MS) })).toEqual([]);
    const path = await journal('j3', recurringTerm());
    expect(await cruiseActionsBacklogItems({ repo: 'ashlrai/other', journalPath: path, now: new Date(NOW_MS) })).toEqual([]);
    expect(await cruiseActionsBacklogItems({ repo: 'AshlrAI/Phantom', journalPath: path, now: new Date(NOW_MS) })).toHaveLength(1);
  });

  it('reads the default journal under ~/.ashlr-runs/metrics when no override is given', async () => {
    const dir = join(home, '.ashlr-runs', 'metrics');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'cruise-actions.jsonl'), recurringZombie().join('\n') + '\n');
    const items = await cruiseActionsBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('zombie');
  });

  it('honours ASHLR_RUNS_DIR and an empty env value falls back to the home runs dir', async () => {
    const custom = join(home, 'custom-runs');
    await mkdir(join(custom, 'metrics'), { recursive: true });
    await writeFile(join(custom, 'metrics', 'cruise-actions.jsonl'), recurringTerm({ job: 'RQ-CUSTOM' }).join('\n') + '\n');
    process.env.ASHLR_RUNS_DIR = custom;
    expect(await cruiseActionsBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW_MS) })).toHaveLength(1);
    // Explicit runsDir wins over the env.
    const other = join(home, 'other-runs');
    await mkdir(join(other, 'metrics'), { recursive: true });
    await writeFile(join(other, 'metrics', 'cruise-actions.jsonl'), recurringEperm({ job: 'RQ-OTHER' }).join('\n') + '\n');
    const viaOpt = await cruiseActionsBacklogItems({ repo: 'ashlrai/phantom', runsDir: other, now: new Date(NOW_MS) });
    expect(viaOpt).toHaveLength(1);
    expect(viaOpt[0]!.prompt).toContain('RQ-OTHER');
    // Empty env is no dir at all — falls back to ~/.ashlr-runs, not cwd.
    process.env.ASHLR_RUNS_DIR = '';
    const fallback = join(home, '.ashlr-runs', 'metrics');
    await mkdir(fallback, { recursive: true });
    await writeFile(join(fallback, 'cruise-actions.jsonl'), recurringKill({ job: 'RQ-FALLBACK' }).join('\n') + '\n');
    const items = await cruiseActionsBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('RQ-FALLBACK');
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const path = await journal('j4', recurringTerm());
    const pad = 'x'.repeat(8_600 * 1024);
    await writeFile(path, pad + '\n' + recurringTerm().join('\n') + '\n');
    const items = await cruiseActionsBacklogItems({ repo: 'ashlrai/phantom', journalPath: path, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const path = await journal('j5', [
      ...recurringTerm({ job: 'RQ-A' }),
      ...recurringKill({ job: 'RQ-B' }),
      ...recurringEperm({ job: 'RQ-C' }),
      ...recurringZombie(),
    ]);
    const opts = { repo: 'ashlrai/phantom', journalPath: path, now: new Date(NOW_MS) };
    const first = await cruiseActionsBacklogItems(opts);
    const second = await cruiseActionsBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeLessThanOrEqual(CRUISE_ACTIONS_MAX_ITEMS);
    expect(first.length).toBe(CRUISE_ACTIONS_MAX_ITEMS);
    expect(await cruiseActionsBacklogItems({ ...opts, limit: 1 })).toHaveLength(1);
  });

  it('appends cruise-actions items through discovery and dedupes on refresh', async () => {
    const dir = join(home, '.ashlr-runs', 'metrics');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'cruise-actions.jsonl'), recurringTerm().join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const actionItems = first.items.filter((i) => i.id.startsWith('fleet-cruise-actions-'));
    expect(actionItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(actionItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-cruise-actions-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-cruise-actions-'))).toHaveLength(1);
  });
});
