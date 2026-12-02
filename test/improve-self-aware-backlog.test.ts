import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  foldSelfAwareCells,
  parseSelfAwareJournal,
  parseSelfAwareRow,
  SELF_AWARE_MAX_ITEMS,
  SELF_AWARE_OPEN_STUCK_MS,
  SELF_AWARE_RECURRING,
  selfAwareBacklogItems,
} from '../src/core/improve/self-aware-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const MIN = 60_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
const CUTOFF = NOW_MS - 72 * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();
const ts = (minAgo: number): string => iso(NOW_MS - minAgo * MIN);

const openRow = (detector: string, key: string, minAgo: number, extra: Record<string, unknown> = {}): string =>
  J({ ts: ts(minAgo), event: 'open', key, detector, owner: 'Core', summary: `${detector} opened`, ...extra });
const resolvedRow = (detector: string, key: string, minAgo: number, openedMinAgo: number, extra: Record<string, unknown> = {}): string =>
  J({ ts: ts(minAgo), event: 'resolved', key, detector, owner: 'Core', opened: ts(openedMinAgo), reason: 'condition cleared', ...extra });
const laneOpen = (lane: string, minAgo: number, queued = 4, running = 0, target = 2): string =>
  openRow('d_lane_stall', `d:${lane}`, minAgo, {
    summary: `lane ${lane}: ${queued} queued, ${running} running`,
    evidence: { lane, queued, ready_tsv_lines: queued, running, target, held: false, last_launch: null, minutes_since_launch: 42, paused: null, status_last_tick: ts(1) },
  });
const exitOpen = (label: string, code: number, minAgo: number): string =>
  openRow('b_launchd_exit', `b:exit:${label}:${code}`, minAgo, {
    summary: `launchd ${label} last exit code ${code}`,
    evidence: { label, last_exit_code: code, state: 'spawn scheduled', runs: 5, run_interval_s: 60 },
  });
const loadOpen = (minAgo: number): string =>
  openRow('e_load', 'e:load', minAgo, {
    summary: 'load1 52.6 >18 for >10 min',
    evidence: { load1: 52.6, cpu_total_pct: 800, cpu_outside_dispatchd_pct: 700, share_outside: 0.87, top5_outside: [{ command: 'node', cpu_pct: 200 }, { command: 'mds', cpu_pct: 40 }] },
  });
const sampleRow = (minAgo: number): string =>
  J({ ts: ts(minAgo), event: 'sample', key: 'e:load', owner: 'Core', detector: 'e_load', evidence: { load1: 40, share_outside: 0.9, top5_outside: [{ command: 'node', cpu_pct: 210 }] } });

describe('parseSelfAwareRow', () => {
  it('keeps detector rows and rejects autofix rows, malformed and out-of-window lines', () => {
    const inside = parseSelfAwareRow(JSON.parse(laneOpen('claude', 60)), CUTOFF, NOW_MS);
    expect(inside).not.toBeNull();
    expect(inside).toMatchObject({ detector: 'd_lane_stall', event: 'open', key: 'd:claude', lane: 'claude', queued: 4, running: 0 });

    // Autofix IncidentStatusLine rows share the file: status/reason, no detector.
    expect(parseSelfAwareRow({ ts: ts(60), key: 'INC-abc', status: 'failed', reason: 'x' }, CUTOFF, NOW_MS)).toBeNull();
    // Wrong event vocabulary, missing detector, missing key, bad ts.
    expect(parseSelfAwareRow({ ts: ts(60), event: 'bogus', key: 'd:x', detector: 'd_lane_stall' }, CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareRow({ ts: ts(60), event: 'open', key: 'd:x' }, CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareRow({ ts: ts(60), event: 'open', detector: 'd_lane_stall' }, CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareRow({ event: 'open', key: 'd:x', detector: 'd_lane_stall' }, CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareRow(null, CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareRow('x', CUTOFF, NOW_MS)).toBeNull();
    // Out-of-window and future rows never count.
    expect(parseSelfAwareRow(JSON.parse(laneOpen('claude', 80 * 60)), CUTOFF, NOW_MS)).toBeNull();
    expect(parseSelfAwareRow(JSON.parse(laneOpen('claude', -60)), CUTOFF, NOW_MS)).toBeNull();
  });

  it('parses launchd labels, opened stamps and host-load evidence honestly', () => {
    const exit = parseSelfAwareRow(JSON.parse(exitOpen('ai.ashlr.reader1', 1, 30)), CUTOFF, NOW_MS);
    expect(exit).toMatchObject({ detector: 'b_launchd_exit', label: 'ai.ashlr.reader1', lastExitCode: 1, exitState: 'spawn scheduled' });
    const close = parseSelfAwareRow(JSON.parse(resolvedRow('b_launchd_exit', 'b:exit:ai.ashlr.reader1:1', 10, 30)), CUTOFF, NOW_MS);
    expect(close?.openedMs).toBe(NOW_MS - 30 * MIN);
    const load = parseSelfAwareRow(JSON.parse(sampleRow(5)), CUTOFF, NOW_MS);
    expect(load).toMatchObject({ event: 'sample', load1: 40, shareOutside: 0.9, topOutside: ['node'] });
    // Missing evidence numbers stay null, never 0.
    const bare = parseSelfAwareRow(JSON.parse(openRow('d_lane_stall', 'd:zai', 5)), CUTOFF, NOW_MS);
    expect(bare?.queued).toBeNull();
    expect(bare?.lane).toBeNull(); // no evidence.lane — key fallback applies at fold time
  });
});

describe('parseSelfAwareJournal', () => {
  it('counts non-detector and malformed lines as invalid, never guessed', () => {
    const text = [
      laneOpen('claude', 60),
      loadOpen(30),
      J({ ts: ts(20), key: 'INC-x', status: 'done', reason: 'ok' }), // autofix row
      'not json',
      '',
      sampleRow(10),
    ].join('\n');
    const { events, invalidRows } = parseSelfAwareJournal(text, CUTOFF, NOW_MS);
    expect(events).toHaveLength(3);
    expect(invalidRows).toBe(2);
  });
});

describe('foldSelfAwareCells', () => {
  const ev = (row: string) => parseSelfAwareRow(JSON.parse(row), CUTOFF, NOW_MS)!;

  it('groups lane stalls by lane with lifecycle matched on opened stamps', () => {
    const events = [
      ev(laneOpen('claude', 300, 9, 0, 3)),
      ev(laneOpen('claude', 200, 7, 0, 3)),
      ev(resolvedRow('d_lane_stall', 'd:claude', 100, 300)),
      ev(laneOpen('claude', 50, 5, 0, 3)), // still open
      ev(laneOpen('codex-cmp', 400, 2, 0, 4)),
      ev(laneOpen('codex-cmp', 350, 3, 1, 4)),
      ev(resolvedRow('d_lane_stall', 'd:codex-cmp', 150, 400)),
      ev(resolvedRow('d_lane_stall', 'd:codex-cmp', 140, 350)),
    ];
    const cells = foldSelfAwareCells(events);
    const claude = cells.find((c) => c.cls === 'lane-stall' && c.group === 'claude')!;
    // The close matched the 300-minute open on its `opened` stamp; the
    // 200- and 50-minute opens are separate incidents still open.
    expect(claude).toMatchObject({ opens: 3, closes: 1, openNow: 2, detector: 'd_lane_stall' });
    expect(claude.queued).toBe(5); // newest open's recorded evidence
    expect(claude.oldestOpenMs).toBe(NOW_MS - 200 * MIN);
    const cmp = cells.find((c) => c.cls === 'lane-stall' && c.group === 'codex-cmp')!;
    expect(cmp).toMatchObject({ opens: 2, closes: 2, openNow: 0, oldestOpenMs: null });
  });

  it('folds launchd exits per label and host-load into one cell', () => {
    const events = [
      ev(exitOpen('ai.ashlr.reader1', 1, 200)),
      ev(exitOpen('ai.ashlr.reader1', 1, 150)),
      ev(exitOpen('ai.ashlr.reader1', 1, 100)),
      ev(exitOpen('ai.ashlr.opus-leader', 2, 90)),
      ev(loadOpen(80)),
      ev(resolvedRow('e_load', 'e:load', 40, 80)),
      ev(loadOpen(30)), // still open
      ev(sampleRow(20)),
      ev(sampleRow(10)),
    ];
    const cells = foldSelfAwareCells(events);
    const reader = cells.find((c) => c.cls === 'launchd-exit' && c.group === 'ai.ashlr.reader1')!;
    expect(reader).toMatchObject({ opens: 3, openNow: 3, lastExitCode: 1 });
    const leader = cells.find((c) => c.cls === 'launchd-exit' && c.group === 'ai.ashlr.opus-leader')!;
    expect(leader.opens).toBe(1);
    const load = cells.find((c) => c.cls === 'host-load')!;
    expect(load).toMatchObject({ opens: 2, closes: 1, openNow: 1, group: 'load', detector: 'e_load' });
    expect(load.load1).toBe(52.6);
    expect(load.shareOutside).toBe(0.87);
    expect(load.cpuOutsidePct).toBe(700);
    expect(load.topOutside).toContain('node');
  });

  it('routes unknown detectors to the generic class keyed by detector+key', () => {
    const events = [
      ev(openRow('mergedrop', 'mergedrop-conflicts-phantom', 100)),
      ev(openRow('mergedrop', 'mergedrop-conflicts-phantom', 90)),
      ev(openRow('mergedrop', 'mergedrop-conflicts-phantom', 80)),
      ev(openRow('mergedrop', 'mergedrop-other-repo', 70)),
    ];
    const cells = foldSelfAwareCells(events);
    const merged = cells.find((c) => c.cls === 'detector' && c.detector === 'mergedrop')!;
    expect(merged.group).toBe('mergedrop:mergedrop-conflicts-phantom');
    expect(merged.opens).toBe(3);
    expect(cells.filter((c) => c.cls === 'detector')).toHaveLength(2);
  });

  it('matches closes FIFO when opened stamps are absent or unmatched', () => {
    const events = [
      ev(laneOpen('claude', 300)),
      ev(laneOpen('claude', 200)),
      // Close with no opened stamp closes the oldest unmatched open.
      ev(J({ ts: ts(100), event: 'resolved', key: 'd:claude', detector: 'd_lane_stall', owner: 'Core', reason: 'cleared' })),
      ev(laneOpen('claude', 50)),
    ];
    const cells = foldSelfAwareCells(events);
    const claude = cells.find((c) => c.group === 'claude')!;
    expect(claude).toMatchObject({ opens: 3, closes: 1, openNow: 2 });
  });
});

describe('selfAwareBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'self-aware-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir with ledger/incidents.jsonl written from the given lines. */
  async function runsDir(name: string, lines: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'ledger'), { recursive: true });
    await writeFile(join(dir, 'ledger', 'incidents.jsonl'), lines.join('\n') + '\n');
    return dir;
  }

  it('emits a lane-stall item for a recurring lane and validates it', async () => {
    const dir = await runsDir('runs-stall', [
      laneOpen('claude', 300, 9, 0, 3), laneOpen('claude', 200, 7, 0, 3), laneOpen('claude', 100, 5, 0, 3),
      resolvedRow('d_lane_stall', 'd:claude', 50, 300),
    ]);
    const items = await selfAwareBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'self-aware' });
    expect(item!.id).toMatch(/^fleet-self-aware-[0-9a-f]{16}$/);
    expect(item!.title).toContain("lane 'claude'");
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('d_lane_stall');
    expect(item!.prompt).toContain('incidents.jsonl');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).toContain('queued=5');
  });

  it('emits launchd-exit and host-load items for their own recurring cells', async () => {
    const dir = await runsDir('runs-mixed', [
      exitOpen('ai.ashlr.reader1', 1, 200), exitOpen('ai.ashlr.reader1', 1, 150), exitOpen('ai.ashlr.reader1', 1, 100),
      exitOpen('ai.ashlr.opus-leader', 2, 90), // only one open — under the bar
      loadOpen(80), resolvedRow('e_load', 'e:load', 40, 80), loadOpen(30), loadOpen(20), sampleRow(10),
    ]);
    const items = await selfAwareBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(2);
    const exit = items.find((i) => i.title.includes('reader1'))!;
    expect(exit.prompt).toContain('b_launchd_exit');
    expect(exit.prompt).toContain('last_exit_code=1');
    const load = items.find((i) => i.title.includes('host-load'))!;
    expect(load.prompt).toContain('e_load');
    expect(load.prompt).toContain('node'); // top outside CPU name
    expect(items.some((i) => i.title.includes('opus-leader'))).toBe(false);
  });

  it('emits a stuck-open item below the recurring bar when the oldest open is old', async () => {
    // One open, but 8h old — over SELF_AWARE_OPEN_STUCK_MS.
    const dir = await runsDir('runs-stuck', [laneOpen('zai', 8 * 60 + 30)]);
    const items = await selfAwareBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain("lane 'zai'");
    expect(items[0]!.prompt).toContain('still open');
    expect(SELF_AWARE_OPEN_STUCK_MS).toBe(6 * HOUR);
  });

  it('emits nothing below the recurring bar, for missing ledgers, or another repository', async () => {
    const thin = await runsDir('runs-thin', [laneOpen('claude', 60), laneOpen('claude', 120)]);
    expect(await selfAwareBacklogItems({ repo: 'ashlrai/phantom', runsDir: thin, now: NOW })).toEqual([]);
    expect(await selfAwareBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such'), now: NOW })).toEqual([]);

    const dir = await runsDir('runs-repo', [
      laneOpen('claude', 300), laneOpen('claude', 200), laneOpen('claude', 100),
    ]);
    expect(await selfAwareBacklogItems({ repo: 'ashlrai/other', runsDir: dir, now: NOW })).toEqual([]);
    expect(await selfAwareBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir, now: NOW })).toHaveLength(1);
    expect(SELF_AWARE_RECURRING).toBe(3);
  });

  it('autofix rows in the same file never count as detector evidence', async () => {
    const dir = await runsDir('runs-autofix', [
      J({ ts: ts(60), key: 'INC-1', status: 'failed', reason: 'boom' }),
      J({ ts: ts(50), key: 'INC-2', status: 'refused', reason: 'no-action' }),
      J({ ts: ts(40), key: 'INC-3', status: 'done', reason: 'ok' }),
    ]);
    expect(await selfAwareBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const dir = await runsDir('runs-trunc', [
      laneOpen('claude', 300), laneOpen('claude', 200), laneOpen('claude', 100),
    ]);
    const pad = 'x'.repeat(5 * 1024 * 1024);
    await writeFile(join(dir, 'ledger', 'incidents.jsonl'), pad + '\n' + [laneOpen('claude', 300), laneOpen('claude', 200), laneOpen('claude', 100)].join('\n') + '\n');
    const items = await selfAwareBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const dir = await runsDir('runs-stable', [
      laneOpen('claude', 300), laneOpen('claude', 200), laneOpen('claude', 100),
      exitOpen('ai.ashlr.reader1', 1, 90), exitOpen('ai.ashlr.reader1', 1, 80), exitOpen('ai.ashlr.reader1', 1, 70),
      loadOpen(60), loadOpen(50), loadOpen(40),
    ]);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await selfAwareBacklogItems(opts);
    const second = await selfAwareBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeGreaterThan(1);
    expect(first.length).toBeLessThanOrEqual(SELF_AWARE_MAX_ITEMS);
    expect(await selfAwareBacklogItems({ ...opts, limit: 1 })).toHaveLength(1);
  });

  it('appends self-aware items through discovery and dedupes on refresh', async () => {
    // Discovery reads the wall clock, unlike the unit cases' explicit now.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    onTestFinished(() => { vi.useRealTimers(); });
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'ledger'), { recursive: true });
    await writeFile(join(runs, 'ledger', 'incidents.jsonl'),
      [laneOpen('claude', 300), laneOpen('claude', 200), laneOpen('claude', 100)].join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const mine = first.items.filter((i) => i.id.startsWith('fleet-self-aware-'));
    expect(mine).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(mine)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-self-aware-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-self-aware-'))).toHaveLength(1);
  });
});
